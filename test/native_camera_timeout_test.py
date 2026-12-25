import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('native_camera', Path(__file__).resolve().parents[1] / 'deploy/native-camera.py')
camera = importlib.util.module_from_spec(spec)
spec.loader.exec_module(camera)


class NativeCameraTimeoutTest(unittest.TestCase):
    def test_slow_client_can_attach_after_one_minute(self):
        elapsed = 0

        class Ended:
            def wait(self, _interval):
                nonlocal elapsed
                elapsed += 10
                return False

        child = SimpleNamespace(poll=lambda: None)
        args = SimpleNamespace(output=Path('/tmp/recording.webm'), smoke_test=False)
        with patch.object(camera.time, 'monotonic', side_effect=lambda: elapsed), \
                patch.object(Path, 'is_file', lambda _: elapsed >= 70):
            camera.wait_for_camera(args, Path('/tmp/client.log'), [child], Ended())
        self.assertEqual(elapsed, 70)


if __name__ == '__main__':
    unittest.main()
