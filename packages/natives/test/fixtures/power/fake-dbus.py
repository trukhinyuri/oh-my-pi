#!/usr/bin/env python3
"""Private bus fixture. Never connects to the host's system/session bus."""
import argparse, importlib, json, os, pathlib, resource, socket, subprocess, sys, tempfile, time


def serve(address):
    import dbus, dbus.bus, dbus.service
    from dbus.mainloop.glib import DBusGMainLoop
    GLib = importlib.import_module('gi.repository.GLib')
    # The Python fixture has no reason to allocate beyond this small bound.
    resource.setrlimit(resource.RLIMIT_AS, (512 * 1024 * 1024, 512 * 1024 * 1024))
    DBusGMainLoop(set_as_default=True)
    bus = dbus.bus.BusConnection(address)
    names = [dbus.service.BusName(name, bus=bus) for name in
             ['org.freedesktop.login1', 'org.freedesktop.ScreenSaver', 'org.omp.PowerProbe']]
    stats = {'acquired': 0, 'released': 0, 'displayAcquired': 0,
             'displayReleased': 0, 'displayDisconnectReleased': 0, 'activeFds': 0}
    cookies = {}
    pipes = set()
    delay = 120
    mode = 'ok'
    def send_after(callback, *args):
        def done():
            callback(*args)
            return False
        GLib.timeout_add(delay, done)
    class Login(dbus.service.Object):
        @dbus.service.method('org.freedesktop.login1.Manager', in_signature='ssss', out_signature='h', async_callbacks=('reply', 'error'))
        def Inhibit(self, what, who, why, how, reply, error):
            if mode == 'login-error':
                error(dbus.exceptions.DBusException('denied', name='org.freedesktop.DBus.Error.AccessDenied'))
                return
            if mode == 'login-hang':
                return
            rd, wr = os.pipe()
            inode = os.fstat(wr).st_ino
            pipes.add(inode)
            fd = dbus.types.UnixFd(wr)
            os.close(wr)
            stats['acquired'] += 1
            stats['activeFds'] += 1
            def closed(source, condition):
                os.close(rd)
                pipes.discard(inode)
                stats['released'] += 1
                stats['activeFds'] -= 1
                return False
            GLib.io_add_watch(rd, GLib.IO_HUP, closed)
            send_after(reply, fd)
    class Screen(dbus.service.Object):
        @dbus.service.method('org.freedesktop.ScreenSaver', in_signature='ss', out_signature='u', async_callbacks=('reply', 'error'), sender_keyword='sender')
        def Inhibit(self, who, why, reply, error, sender):
            cookie = stats['displayAcquired'] + 1
            cookies[cookie] = sender
            stats['displayAcquired'] += 1
            if mode == 'display-hang':
                return
            send_after(reply, dbus.UInt32(cookie))
        @dbus.service.method('org.freedesktop.ScreenSaver', in_signature='u', out_signature='', async_callbacks=('reply', 'error'))
        def UnInhibit(self, cookie, reply, error):
            if mode == 'release-hang':
                return
            if cookies.pop(int(cookie), None) is not None:
                stats['displayReleased'] += 1
            send_after(reply)
    class Control(dbus.service.Object):
        @dbus.service.method('org.omp.PowerProbe', in_signature='su', out_signature='')
        def Configure(self, value, milliseconds):
            nonlocal mode, delay
            mode, delay = str(value), int(milliseconds)
        @dbus.service.method('org.omp.PowerProbe', in_signature='', out_signature='s')
        def Stats(self):
            return json.dumps({**stats, 'activeCookies': len(cookies)})
        @dbus.service.method('org.omp.PowerProbe', in_signature='u', out_signature='b')
        def OwnsInhibitor(self, pid):
            # Only the disposable client's own PID is supplied by the oracle.
            # Unlike a server-side allocation counter, this proves the fd has
            # actually reached the client before JS handoff is permitted.
            for entry in pathlib.Path(f'/proc/{int(pid)}/fd').iterdir():
                try:
                    target = entry.readlink().as_posix()
                except (FileNotFoundError, PermissionError):
                    continue
                if target in {f'pipe:[{inode}]' for inode in pipes}:
                    return True
            return False
    def disconnected(name, old, new):
        if new:
            return
        lost = [cookie for cookie, sender in cookies.items() if sender == name]
        for cookie in lost:
            del cookies[cookie]
            stats['displayDisconnectReleased'] += 1
    bus.add_signal_receiver(disconnected, signal_name='NameOwnerChanged', dbus_interface='org.freedesktop.DBus')
    objects = [Login(bus, '/org/freedesktop/login1'), Screen(bus, '/org/freedesktop/ScreenSaver'), Control(bus, '/org/omp/PowerProbe')]
    print('ready', flush=True)
    GLib.MainLoop().run()


def run(addon, mode, output):
    import dbus, dbus.bus
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    root = pathlib.Path(__file__).resolve().parent
    socket_dir = tempfile.TemporaryDirectory(prefix='omp-power-', dir='/tmp')
    daemon = None
    service = None
    try:
        daemon = subprocess.Popen(['dbus-daemon', '--session', '--nofork', '--print-address=1'], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        assert daemon.stdout is not None
        address = daemon.stdout.readline().strip()
        assert address.startswith('unix:'), address
        service = subprocess.Popen([sys.executable, __file__, '--serve', address], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        assert service.stdout is not None
        assert service.stdout.readline().strip() == 'ready'
        env = {**os.environ, 'DBUS_SYSTEM_BUS_ADDRESS': address, 'DBUS_SESSION_BUS_ADDRESS': address}
        # Child only receives the isolated bus address. Native calls cannot inhibit the real host.
        completed = subprocess.run(['bun', str(root / 'native-probe.ts'), addon, mode], env=env, capture_output=True, text=True, timeout=45)
        bus = dbus.bus.BusConnection(address)
        control = dbus.Interface(bus.get_object('org.omp.PowerProbe', '/org/omp/PowerProbe'), 'org.omp.PowerProbe')
        edges = []
        if mode == 'candidate' and completed.returncode == 0:
            for scenario in ['missing-bus', 'silent-auth', 'shutdown-pending', 'natural-pending', 'last-env-handoff', 'last-env-display']:
                endpoint = pathlib.Path(socket_dir.name) / f'{scenario}.socket'
                listener = None
                try:
                    if scenario == 'silent-auth':
                        listener = socket.socket(socket.AF_UNIX)
                        listener.bind(str(endpoint))
                        listener.listen(1)
                    edge_env = dict(env)
                    if scenario in ['missing-bus', 'silent-auth']:
                        edge_env['DBUS_SYSTEM_BUS_ADDRESS'] = f'unix:path={endpoint}'
                    else:
                        control.Configure('ok', dbus.UInt32(120))
                    script = 'native-last-env.ts' if scenario in ['last-env-handoff', 'last-env-display'] else 'native-edge.ts'
                    try:
                        edge = subprocess.run(['bun', str(root / script), addon, scenario],
                                              env=edge_env, capture_output=True, text=True, timeout=15)
                        code = edge.returncode
                        if scenario == 'natural-pending' and 'natural-pending:released' not in edge.stdout:
                            code = code or 1
                        if scenario in ['last-env-handoff', 'last-env-display'] and '"acquiredInClient":true' not in edge.stdout:
                            code = code or 1
                        if scenario == 'last-env-display' and '"cookieAcquired":true' not in edge.stdout:
                            code = code or 1
                        edges.append({'scenario': scenario, 'exit_code': code,
                                      'stdout': edge.stdout, 'stderr': edge.stderr})
                    except subprocess.TimeoutExpired as error:
                        edges.append({'scenario': scenario, 'exit_code': 124, 'timed_out': True,
                                      'stdout': (error.stdout or b'').decode(),
                                      'stderr': (error.stderr or b'').decode()})
                finally:
                    if listener is not None:
                        listener.close()
                        endpoint.unlink(missing_ok=True)
            # The fixture may still own the duplicate FD until its delayed
            # reply callback runs; wait only for these isolated resources.
            deadline = time.monotonic() + 2
            while time.monotonic() < deadline:
                current = json.loads(str(control.Stats()))
                if current['activeFds'] == 0 and current['activeCookies'] == 0:
                    break
                time.sleep(0.02)
        final_stats = json.loads(str(control.Stats()))
        exit_code = completed.returncode or next((e['exit_code'] for e in edges if e['exit_code']), 0)
        if final_stats['activeFds'] or final_stats['activeCookies']:
            exit_code = exit_code or 1
        result = {'mode': mode, 'exit_code': exit_code, 'stdout': completed.stdout,
                  'stderr': completed.stderr, 'edges': edges, 'final_bus_stats': final_stats,
                  'real_sleep_settings_touched': False}
        if output:
            pathlib.Path(output).write_text(json.dumps(result, indent=2) + '\n')
        print(json.dumps(result, indent=2))
        return exit_code
    finally:
        try:
            if service is not None:
                service.terminate(); service.communicate(timeout=5)
        finally:
            try:
                if daemon is not None:
                    daemon.terminate(); daemon.communicate(timeout=5)
            finally:
                socket_dir.cleanup()

if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--serve')
    parser.add_argument('--addon')
    parser.add_argument('--mode', choices=['baseline', 'candidate'], default='baseline')
    parser.add_argument('--output')
    args = parser.parse_args()
    if args.serve:
        serve(args.serve)
    else:
        sys.exit(run(args.addon, args.mode, args.output))
