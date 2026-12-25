import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import select
import signal
import subprocess
import sys
import tempfile
from threading import Event
import time


INSTALLATION = Path(__file__).resolve().parent
ATTACHMENT_FILENAME = 'camera.attached'
CAMERA_STARTUP_TIMEOUT_SECONDS = 180


def stop_process(process, timeout=3):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


@contextmanager
def open_display(scratch, width, height):
    read, write = os.pipe()
    try:
        try:
            server = subprocess.Popen([
                'Xvfb', '-displayfd', str(write), '-screen', '0', f'{width}x{height}x24',
                '-nolisten', 'tcp', '-noreset',
            ], pass_fds=[write], stdout=subprocess.DEVNULL, env={**os.environ, 'XDG_RUNTIME_DIR': str(scratch)})
        finally:
            os.close(write)
        try:
            ready, _, _ = select.select([read], [], [], 8)
            number = os.read(read, 32).decode().strip() if ready else ''
            if not number.isdecimal() or server.poll() is not None:
                raise RuntimeError('Could not start the spectator display')
            yield server, f':{number}.0'
        finally:
            stop_process(server)
    finally:
        os.close(read)


def java_command(args, scratch):
    root = INSTALLATION / 'client'
    client = json.loads((root / 'client.json').read_text())
    game = scratch / 'game'
    game.mkdir()
    (game / 'options.txt').write_text(
        f'renderDistance:6\nmaxFps:{args.fps}\nsimulationDistance:5\nsoundCategory_master:0.0\n'
        'pauseOnLostFocus:false\nfullscreen:true\nhideGui:true\nchatVisibility:2\n'
        'bobView:false\nrenderClouds:false\nparticles:0\nenableVsync:false\ntutorialStep:none\n')
    return [
        'nice', '-n', '5', str(INSTALLATION / 'java' / 'bin' / 'java'),
        '-Xmx850m', '-XX:ActiveProcessorCount=2', '-XX:+ExitOnOutOfMemoryError',
        f'-Djava.io.tmpdir={scratch}', f'-Duser.home={scratch}', f'-Djava.library.path={root / "natives"}',
        f'-Dorg.lwjgl.librarypath={root / "natives"}',
        '-cp', os.pathsep.join(str(root / path) for path in client['classpath'] if not path.endswith('-natives-linux.jar')),
        'net.minecraft.client.main.Main', '--username', args.username, '--version', client['version'],
        '--versionType', 'release', '--gameDir', str(game), '--assetsDir', str(root / 'assets'),
        '--assetIndex', client['assetIndex'], '--userType', 'legacy', '--accessToken', '0',
        '--width', str(args.width), '--height', str(args.height),
        *([] if args.smoke_test else ['--quickPlayMultiplayer', 'minecraft:25565']),
    ]


def wait_for_camera(args, print_log, children, ended):
    deadline = time.monotonic() + CAMERA_STARTUP_TIMEOUT_SECONDS
    while not ended.wait(.1):
        if any(child.poll() is not None for child in children):
            raise RuntimeError('The native Minecraft client or display exited during startup')
        if args.smoke_test:
            if 'minecraft:textures/atlas/gui.png-atlas' in print_log.read_text(errors='replace'):
                return
        elif args.output.with_name(ATTACHMENT_FILENAME).is_file():
            return
        if time.monotonic() >= deadline:
            raise RuntimeError('The native spectator did not become ready before the startup timeout')
    raise RuntimeError('The run ended before the native camera attached')


def start_encoder(args, display, environment):
    return subprocess.Popen([
        'nice', '-n', '5', 'ffmpeg', '-n', '-hide_banner', '-loglevel', 'warning',
        '-f', 'x11grab', '-framerate', str(args.fps), '-video_size', f'{args.width}x{args.height}',
        '-i', display, '-an', '-c:v', 'libvpx-vp9', '-threads', '2', '-deadline', 'realtime',
        '-cpu-used', '6', '-row-mt', '1', '-lag-in-frames', '0', '-b:v', '0', '-crf', '38',
        '-pix_fmt', 'yuv420p', '-g', str(8 * args.fps), '-cluster_time_limit', '1000', '-flush_packets', '1',
        *(['-t', '1'] if args.smoke_test else []), '-f', 'webm', str(args.output),
    ], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, env=environment)


def close_encoder(process):
    if process.poll() is not None:
        return
    try:
        process.communicate(input=b'q\n', timeout=6)
    except subprocess.TimeoutExpired:
        stop_process(process)


def valid_video(path, args):
    try:
        result = subprocess.run([
            'ffprobe', '-v', 'error', '-select_streams', 'v:0',
            '-show_entries', 'format=duration:stream=codec_name,width,height', '-of', 'json', str(path),
        ], capture_output=True, text=True, check=True, timeout=8)
        info = json.loads(result.stdout)
        return (info.get('streams') == [{'codec_name': 'vp9', 'width': args.width, 'height': args.height}] and
                float(info.get('format', {}).get('duration', 0)) > 0)
    except (OSError, ValueError, subprocess.SubprocessError):
        return False


def recover_video(args):
    recovered = args.output.with_name(f'{args.output.stem}.recovered.webm')
    try:
        result = subprocess.run([
            'ffmpeg', '-nostdin', '-y', '-hide_banner', '-loglevel', 'error',
            '-err_detect', 'ignore_err', '-i', str(args.output), '-map', '0:v:0', '-c', 'copy', str(recovered),
        ], timeout=15)
        if result.returncode != 0 or not valid_video(recovered, args):
            return False
        recovered.replace(args.output)
        return True
    except (OSError, subprocess.SubprocessError):
        return False
    finally:
        recovered.unlink(missing_ok=True)


def capture(args, scratch, ended):
    attachment = args.output.with_name(ATTACHMENT_FILENAME)
    with open_display(scratch, args.width, args.height) as (server, display):
        environment = {**os.environ, 'DISPLAY': display, 'LIBGL_ALWAYS_SOFTWARE': '1',
                       'LP_NUM_THREADS': '2', 'ALSOFT_DRIVERS': 'null', 'MESA_SHADER_CACHE_DISABLE': '1'}
        java_log = scratch / 'minecraft.log'
        with java_log.open('w') as log:
            client = subprocess.Popen(java_command(args, scratch), cwd=scratch, env=environment,
                                      stdout=log, stderr=subprocess.STDOUT)
        encoder = None
        interruption = None
        try:
            wait_for_camera(args, java_log, [client, server], ended)
            encoder = start_encoder(args, display, environment)
            while encoder.poll() is None and not ended.wait(.15):
                if any(child.poll() is not None for child in (client, server)):
                    interruption = 'The native Minecraft client or display exited during recording'
                    break
                if not args.smoke_test and not attachment.is_file():
                    interruption = 'The native Minecraft spectator disconnected'
                    break
            if interruption is None and not args.smoke_test and encoder.poll() is not None and not ended.is_set():
                interruption = f'The native encoder exited early with code {encoder.returncode}'
        except RuntimeError:
            if encoder is None and not ended.is_set():
                print(java_log.read_text(errors='replace')[-2000:], file=sys.stderr)
            raise
        finally:
            if encoder is not None:
                close_encoder(encoder)
            stop_process(client)
        if encoder.returncode != 0 and interruption is None:
            interruption = f'The native encoder stopped with code {encoder.returncode}'
        if interruption:
            if not args.smoke_test and (valid_video(args.output, args) or recover_video(args)):
                print(f'Native Minecraft recording ended early. Preserved playable footage. {interruption}.', file=sys.stderr)
                return
            raise RuntimeError(interruption)
        if not valid_video(args.output, args):
            raise RuntimeError('The native recorder did not produce a playable video')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path)
    parser.add_argument('--width', type=int, default=854)
    parser.add_argument('--height', type=int, default=480)
    parser.add_argument('--fps', type=int, default=18)
    parser.add_argument('--smoke-test', action='store_true')
    args = parser.parse_args()
    args.username = 'AcaciaSmoke' if args.smoke_test else os.environ.get('MINE_AI_CAMERA_NAME', '')
    if not args.smoke_test and (args.output is None or not re.fullmatch(r'Cam_[a-f0-9]{12}', args.username)):
        parser.error('A recording output and a reserved MINE_AI_CAMERA_NAME are required')
    if not all(64 <= size <= 1920 and size % 2 == 0 for size in (args.width, args.height)) or not 1 <= args.fps <= 30:
        parser.error('Unsupported recording dimensions or frame rate')

    ended = Event()
    for stop_signal in (signal.SIGINT, signal.SIGTERM):
        signal.signal(stop_signal, lambda *_: ended.set())
    try:
        with tempfile.TemporaryDirectory(prefix='acacia-camera-') as directory:
            scratch = Path(directory)
            args.output = args.output.resolve() if args.output else scratch / 'smoke.webm'
            capture(args, scratch, ended)
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
        print(f'Native Minecraft recording failed: {error}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
