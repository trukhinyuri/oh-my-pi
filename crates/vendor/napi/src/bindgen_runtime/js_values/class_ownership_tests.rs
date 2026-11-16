//! Faults target the actual new_instance() implementation, not a branch model.
use super::*;
use std::cell::RefCell;
use std::sync::{Arc, atomic::{AtomicUsize, Ordering}};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Fault { None, Reference, Constructor, Wrap, Tag }
struct Host { fault: Fault, wrapped: *mut std::ffi::c_void }
thread_local! { static HOST: RefCell<Host> = const { RefCell::new(Host { fault: Fault::None, wrapped: ptr::null_mut() }) }; }

pub(super) mod sys {
  pub use crate::sys::*;
  use super::{Fault, HOST};
  use std::{ffi::c_void, ptr};

  pub unsafe fn napi_get_reference_value(_: napi_env, _: napi_ref, value: *mut napi_value) -> napi_status {
    if HOST.with(|h| h.borrow().fault == Fault::Reference) { return Status::napi_generic_failure; }
    *value = ptr::NonNull::<u8>::dangling().as_ptr().cast();
    Status::napi_ok
  }

  pub unsafe fn napi_new_instance(_: napi_env, _: napi_value, _: usize, _: *const napi_value, value: *mut napi_value) -> napi_status {
    assert!(crate::__private::___CALL_FROM_FACTORY.with(|flag| flag.get()));
    if HOST.with(|h| h.borrow().fault == Fault::Constructor) { return Status::napi_generic_failure; }
    *value = ptr::NonNull::<u8>::dangling().as_ptr().cast();
    Status::napi_ok
  }

  pub unsafe fn napi_wrap(_: napi_env, _: napi_value, data: *mut c_void, _: napi_finalize, _: *mut c_void, reference: *mut napi_ref) -> napi_status {
    if HOST.with(|h| h.borrow().fault == Fault::Wrap) { return Status::napi_generic_failure; }
    *reference = Box::into_raw(Box::new(0u8)).cast();
    HOST.with(|h| h.borrow_mut().wrapped = data);
    Status::napi_ok
  }
}

#[cfg(all(feature = "napi8", not(target_family = "wasm")))]
pub(super) unsafe fn tag_object(_: sys::napi_env, _: sys::napi_value, _: &sys::napi_type_tag) -> Result<()> {
  if HOST.with(|h| h.borrow().fault == Fault::Tag) {
    Err(crate::Error::from_reason("injected tag failure"))
  } else {
    Ok(())
  }
}

struct Resource {
  drops: Arc<AtomicUsize>,
  #[cfg(unix)]
  _held: std::os::unix::net::UnixStream,
}
impl Drop for Resource {
  fn drop(&mut self) { self.drops.fetch_add(1, Ordering::SeqCst); }
}
impl ObjectFinalize for Resource {}
impl crate::bindgen_runtime::TypeTag for Resource {
  fn type_tag() -> sys::napi_type_tag { sys::napi_type_tag { lower: 1, upper: 2 } }
}

#[test]
fn ownership_class_pre_wrap_faults_reclaim_box_and_restore_factory_flag() {
  for fault in [Fault::Reference, Fault::Constructor, Fault::Wrap] {
    for previous in [false, true] {
      HOST.with(|h| *h.borrow_mut() = Host { fault, wrapped: ptr::null_mut() });
      crate::__private::___CALL_FROM_FACTORY.with(|flag| flag.set(previous));
      let drops = Arc::new(AtomicUsize::new(0));
      #[cfg(unix)]
      let (mut observer, held) = std::os::unix::net::UnixStream::pair().unwrap();
      let resource = Resource { drops: drops.clone(), #[cfg(unix)] _held: held };
      let raw = Box::into_raw(Box::new(resource));
      assert!(unsafe { new_instance::<Resource>(ptr::null_mut(), raw.cast(), ptr::null_mut()) }.is_err());
      assert_eq!(drops.load(Ordering::SeqCst), 1, "{fault:?}");
      assert_eq!(crate::__private::___CALL_FROM_FACTORY.with(|flag| flag.get()), previous);
      assert!(HOST.with(|h| h.borrow().wrapped.is_null()));
      assert!(super::super::value_ref::REFERENCE_MAP.with(|map| map.borrow_mut(|map| !map.contains_key(&raw.cast()))));
      #[cfg(unix)] {
        use std::io::Read;
        observer.set_read_timeout(Some(std::time::Duration::from_millis(100))).unwrap();
        assert_eq!(observer.read(&mut [0u8; 1]).unwrap(), 0, "acquired resource leaked at {fault:?}");
      }
    }
  }
  crate::__private::___CALL_FROM_FACTORY.with(|flag| flag.set(false));
}

#[test]
fn ownership_class_post_wrap_failure_leaves_one_owner_and_recovery_succeeds() {
  // A failed tag is past the ownership boundary. Reclaiming here would leave
  // the host finalizer holding freed memory. Also test a successful next call.
  let mut cases = vec![Fault::None];
  #[cfg(all(feature = "napi8", not(target_family = "wasm")))]
  cases.insert(0, Fault::Tag);
  for fault in cases {
    HOST.with(|h| *h.borrow_mut() = Host { fault, wrapped: ptr::null_mut() });
    crate::__private::___CALL_FROM_FACTORY.with(|flag| flag.set(false));
    let drops = Arc::new(AtomicUsize::new(0));
    #[cfg(unix)]
    let (_observer, held) = std::os::unix::net::UnixStream::pair().unwrap();
    let raw = Box::into_raw(Box::new(Resource { drops: drops.clone(), #[cfg(unix)] _held: held }));
    let result = unsafe { new_instance::<Resource>(ptr::null_mut(), raw.cast(), ptr::null_mut()) };
    assert_eq!(result.is_err(), fault == Fault::Tag);
    assert_eq!(drops.load(Ordering::SeqCst), 0, "wrapped resource must remain finalizer-owned");
    assert!(!crate::__private::___CALL_FROM_FACTORY.with(|flag| flag.get()));
    assert_eq!(HOST.with(|h| h.borrow().wrapped), raw.cast());
    let entry = super::super::value_ref::REFERENCE_MAP.with(|map| map.borrow_mut(|map| map.remove(&raw.cast()))).unwrap();
    // The fake host has no GC. Reclaim exactly the ownership it accepted,
    // including the reference callback allocation installed after wrapping.
    unsafe {
      let callbacks = Arc::from_raw(entry.2);
      let callback = Box::from_raw(callbacks.get());
      callback();
      drop(Box::from_raw(entry.1.cast::<u8>()));
      drop(Box::from_raw(raw));
    }
    assert_eq!(drops.load(Ordering::SeqCst), 1);
  }
}
