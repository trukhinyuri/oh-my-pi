//! Executes the production run() path with a deterministic N-API boundary.
//! No live Node environment, OS power service, or function-pointer mutation.
use super::*;
use std::cell::RefCell;
use std::sync::{Arc, atomic::{AtomicUsize, Ordering}};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Fault { None, Undefined, Promise, Create, Queue }

struct Host {
  fault: Fault,
  deferred: sys::napi_deferred,
  data: *mut c_void,
  created: usize,
  deleted: usize,
  settled: usize,
  queued: usize,
}

impl Host {
  fn new(fault: Fault) -> Self {
    Self { fault, deferred: ptr::null_mut(), data: ptr::null_mut(), created: 0, deleted: 0, settled: 0, queued: 0 }
  }
}

thread_local! { static HOST: RefCell<Host> = RefCell::new(Host::new(Fault::None)); }

pub(super) mod sys {
  pub use crate::sys::*;
  use super::{Fault, HOST};
  use std::{ffi::c_void, ptr};

  pub unsafe fn napi_get_undefined(_: napi_env, value: *mut napi_value) -> napi_status {
    if HOST.with(|h| h.borrow().fault == Fault::Undefined) { return Status::napi_generic_failure; }
    *value = ptr::NonNull::<u8>::dangling().as_ptr().cast();
    Status::napi_ok
  }

  pub unsafe fn napi_create_promise(_: napi_env, deferred: *mut napi_deferred, value: *mut napi_value) -> napi_status {
    if HOST.with(|h| h.borrow().fault == Fault::Promise) { return Status::napi_generic_failure; }
    *deferred = Box::into_raw(Box::new(0u8)).cast();
    *value = ptr::NonNull::<u8>::dangling().as_ptr().cast();
    HOST.with(|h| h.borrow_mut().deferred = *deferred);
    Status::napi_ok
  }

  pub unsafe fn napi_create_async_work(
    _: napi_env, _: napi_value, _: napi_value,
    _: napi_async_execute_callback, _: napi_async_complete_callback,
    data: *mut c_void, work: *mut napi_async_work,
  ) -> napi_status {
    if HOST.with(|h| h.borrow().fault == Fault::Create) { return Status::napi_generic_failure; }
    *work = Box::into_raw(Box::new(0u8)).cast();
    HOST.with(|h| { let mut h = h.borrow_mut(); h.created += 1; h.data = data; });
    Status::napi_ok
  }

  pub unsafe fn napi_queue_async_work(_: napi_env, _: napi_async_work) -> napi_status {
    if HOST.with(|h| h.borrow().fault == Fault::Queue) { return Status::napi_generic_failure; }
    HOST.with(|h| h.borrow_mut().queued += 1);
    Status::napi_ok
  }

  pub unsafe fn napi_delete_async_work(_: napi_env, work: napi_async_work) -> napi_status {
    drop(Box::from_raw(work.cast::<u8>()));
    HOST.with(|h| h.borrow_mut().deleted += 1);
    Status::napi_ok
  }

  pub unsafe fn napi_resolve_deferred(_: napi_env, deferred: napi_deferred, _: napi_value) -> napi_status {
    HOST.with(|h| {
      let mut h = h.borrow_mut();
      assert_eq!(deferred, h.deferred);
      h.deferred = ptr::null_mut();
      h.settled += 1;
    });
    drop(Box::from_raw(deferred.cast::<u8>()));
    Status::napi_ok
  }
}

struct ReleaseTask {
  drops: Arc<AtomicUsize>,
  #[cfg(unix)]
  _held: std::os::unix::net::UnixStream,
}

impl Drop for ReleaseTask {
  fn drop(&mut self) { self.drops.fetch_add(1, Ordering::SeqCst); }
}

impl crate::Task for ReleaseTask {
  type Output = ();
  type JsValue = ();
  fn compute(&mut self) -> Result<()> { Ok(()) }
  fn resolve(&mut self, _: Env, _: ()) -> Result<()> { Ok(()) }
}

#[test]
fn ownership_dispatch_failures_reclaim_task_handle_and_hidden_deferred() {
  for fault in [Fault::Undefined, Fault::Promise, Fault::Create, Fault::Queue] {
    HOST.with(|h| *h.borrow_mut() = Host::new(fault));
    let drops = Arc::new(AtomicUsize::new(0));
    #[cfg(unix)]
    let (mut observer, held) = std::os::unix::net::UnixStream::pair().unwrap();
    let task = ReleaseTask { drops: drops.clone(), #[cfg(unix)] _held: held };
    let status = Rc::new(Cell::new(0));
    assert!(run(ptr::null_mut(), task, Some(status.clone())).is_err(), "{fault:?}");
    assert_eq!(status.get(), 1, "a later abort must not cancel a null/freed handle");
    assert_eq!(drops.load(Ordering::SeqCst), 1, "sole resource owner dropped exactly once");
    #[cfg(unix)] {
      use std::io::Read;
      observer.set_read_timeout(Some(std::time::Duration::from_millis(100))).unwrap();
      assert_eq!(observer.read(&mut [0u8; 1]).unwrap(), 0, "kernel-held endpoint leaked after {fault:?}");
    }
    HOST.with(|h| {
      let h = h.borrow();
      assert_eq!(h.queued, 0);
      assert_eq!(h.created, h.deleted);
      assert!(h.deferred.is_null());
      assert_eq!(h.settled, usize::from(matches!(fault, Fault::Create | Fault::Queue)));
    });
  }
}

#[test]
fn ownership_success_transfers_once_and_does_not_drop_queued_task() {
  HOST.with(|h| *h.borrow_mut() = Host::new(Fault::None));
  let drops = Arc::new(AtomicUsize::new(0));
  #[cfg(unix)]
  let (_observer, held) = std::os::unix::net::UnixStream::pair().unwrap();
  let task = ReleaseTask { drops: drops.clone(), #[cfg(unix)] _held: held };
  let promise = run(ptr::null_mut(), task, None).unwrap();
  assert_eq!(drops.load(Ordering::SeqCst), 0);
  let (data, deferred) = HOST.with(|h| { let h = h.borrow(); assert_eq!(h.queued, 1); (h.data, h.deferred) });
  // The fake queue deliberately has no worker. Simulate completion ownership
  // without calling compute/resolve or the real host's JS conversion API.
  drop(unsafe { Box::from_raw(data.cast::<AsyncWork<ReleaseTask>>()) });
  unsafe {
    sys::napi_delete_async_work(ptr::null_mut(), promise.napi_async_work);
    sys::napi_resolve_deferred(ptr::null_mut(), deferred, ptr::null_mut());
  }
  assert_eq!(drops.load(Ordering::SeqCst), 1);
}
