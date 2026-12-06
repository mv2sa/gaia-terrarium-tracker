import io
import struct
import unittest

from raw_camera_backup import VERSION
from raw_camera_backup import camera_contract as c
from raw_camera_backup import framing as f


class CameraTests(unittest.TestCase):
    def error(self, code, fn, *args, **kwargs):
        with self.assertRaises(c.ContractError) as caught:
            fn(*args, **kwargs)
        self.assertEqual(caught.exception.code, code)

    def test_timestamp(self):
        self.assertEqual(VERSION, "1.0.0")
        for value in ("20000229000000", "00000229235959", "20241231235959"):
            self.assertTrue(c.valid_timestamp(value))
        for value in ("19000229000000", "20230229000000", "20240001000000",
                      "20241301000000", "20240100240000", "20240101240000",
                      "20240101006000", "20240101000060", "２０２４0101000000", ""):
            self.assertFalse(c.valid_timestamp(value), value)

    def test_filename_and_prefix(self):
        parsed = c.parse_camera_frame_filename("My Cam_20240229010203.JPEG")
        self.assertEqual(parsed["extension"], "jpeg")
        self.assertTrue(parsed["validTimestamp"])
        self.assertTrue(c.match_camera_prefix(parsed["cameraBasename"], " my cam "))
        self.assertFalse(c.match_camera_prefix("camera2_", "camera"))
        self.assertTrue(c.match_camera_prefix("CAM", "cam"))
        self.assertFalse(c.match_camera_prefix("cam", "  "))
        for name in (None, "", "x/y20240101000000.jpg", "x\\y20240101000000.jpg",
                     "x\0y20240101000000.jpg", "x\x7fy20240101000000.jpg",
                     "uploaded_20240101000000.jpg", "UPLOADED-20240101000000.jpeg",
                     "uploaded 20240101000000.jpg", "x.txt"):
            self.assertIsNone(c.parse_camera_frame_filename(name), name)
        self.assertFalse(c.parse_camera_frame_filename("x20240230000000.jpg")["validTimestamp"])

    def test_paths_and_entries(self):
        path = "2024/02/29/cam_20240229010203.jpg"
        self.assertEqual(c.validate_relative_frame_path(path)["date"], "2024-02-29")
        for path in (None, "", "../02/29/x.jpg", "2024/02/30/x20240230000000.jpg",
                     "2024/02/29/x20240301000000.jpg", "2024/02/29/uploaded_20240229000000.jpg",
                     "2024/02/29/" + "x" * 238 + "20240229000000.jpg",
                     "2024/02/29/\ud80020240229000000.jpg"):
            self.error("INVALID_FRAME_PATH", c.validate_relative_frame_path, path)
        long_path = "2024/02/29/" + "x" * 122 + "20240229000000.jpg"
        self.assertEqual(c.validate_relative_frame_path(long_path)["path"], long_path)
        self.assertFalse(c.match_camera_prefix("cam\u0085more", "cam"))
        self.assertTrue(c.match_camera_prefix("cam\u00a0more", "cam"))
        self.assertTrue(c.match_camera_prefix("cam", "\ufeffcam\ufeff"))
        self.assertFalse(c.match_camera_prefix("cam", "\u0085cam"))
        self.assertIsNotNone(c.parse_camera_frame_filename("uploaded\u0085x20240229000000.jpg"))
        self.assertIsNone(c.parse_camera_frame_filename("uploaded\u00a0x20240229000000.jpg"))
        for depth, name, parts in ((0, "2024", ()), (1, "02", ("2024",)),
                                   (2, "29", ("2024", "02"))):
            self.assertEqual(c.classify_directory_entry(depth, name, date_parts=parts,
                                                        is_dir=True), "date_dir")
        self.assertEqual(c.classify_directory_entry(3, "x20240229000000.jpg",
                         date_parts=("2024", "02", "29"), is_dir=False), "frame")
        for depth in (0, 1, 2, 3):
            self.assertEqual(c.classify_directory_entry(depth, "sidecar.txt", is_dir=False),
                             "ignore")
        for name in ("", ".", "..", "a/b", "a\0b", "a\nb"):
            self.error("SOURCE_INVALID_NAME", c.classify_directory_entry, 0, name, is_dir=True)
        for depth, name, parts in ((0, "20", ()), (2, "30", ("2024", "02")),
                                   (2, "01", ()), (3, "subdir", ()), (4, "x", ())):
            self.error("SOURCE_INVALID_DIRECTORY", c.classify_directory_entry,
                       depth, name, date_parts=parts, is_dir=True)
        for depth, name in ((0, "x.jpg"), (3, "bad.jpeg"),
                            (3, "uploaded_20240229000000.jpg"),
                            (3, "x20240301000000.jpg")):
            self.error("SOURCE_INVALID_FILE", c.classify_directory_entry, depth, name,
                       date_parts=("2024", "02", "29"), is_dir=False)

    def test_registry(self):
        registry = {"terrariums": [None, {}, {"id": "demo"}, {"id": "demo-foo"},
            {"id": "reference", "role": "reference"}, {"id": "no", "has_camera": False},
            {"id": "z", "camera_prefix": "  Cam  ", "secret": "secret"},
            {"id": "a", "has_camera": False, "camera_prefix": " A "},
            {"id": "b", "camera_prefix": ""}]}
        self.assertEqual(c.project_camera_registry(registry),
                         [{"id": "a", "camera_prefix": "A"}, {"id": "b", "camera_prefix": None},
                          {"id": "demo", "camera_prefix": None}, {"id": "z", "camera_prefix": "Cam"}])
        self.assertEqual(c.project_camera_registry(None), [])
        self.assertEqual(c.project_camera_registry({"terrariums": {}}), [])


class FramingTests(unittest.TestCase):
    def error(self, code, fn, *args, **kwargs):
        with self.assertRaises(f.FramingError) as caught:
            fn(*args, **kwargs)
        self.assertEqual(caught.exception.code, code)

    def test_json_and_id(self):
        run = "a" * 32
        self.assertEqual(f.validate_run_id(run), run)
        for value in (None, "A" * 32, "a" * 31, "g" * 32):
            self.error("INVALID_RUN_ID", f.validate_run_id, value)
        self.assertEqual(f.canonical_json({"é": 1, "a": [True]}),
                         b'{"a":[true],"\\u00e9":1}\n')
        self.assertEqual(f.parse_strict_json(b'{"a":[1]}'), {"a": [1]})
        for value in (b"", b"\xff", b'{"a":1,"a":2}', b"NaN", b"Infinity",
                      b"[" * 17 + b"0" + b"]" * 17, b"{"):
            self.error("INVALID_JSON", f.parse_strict_json, value)
        self.error("INVALID_JSON", f.parse_strict_json, b"123", max_bytes=2)

    def test_stream(self):
        run = "a" * 32
        out = io.BytesIO()
        calls = []
        writer = f.FrameWriter(out, check=lambda: calls.append(1))
        data = b"x" * (f.FRAME_MAX + 1)
        self.assertEqual(writer.write(data), len(data))
        writer.finish_stream()
        raw = out.getvalue() + (f.CMD_OK_PREFIX + run + "\n").encode()
        stream = f.FramedSubstream(io.BytesIO(raw), run, check=lambda: calls.append(1))
        self.assertEqual(stream.read(0), b"")
        self.assertEqual(stream.read(10), data[:10])
        self.assertEqual(stream.read(), data[10:])
        self.assertEqual(stream.read(), b"")
        self.assertTrue(calls)
        for raw, code in ((b"\0", "STREAM_TRUNCATED"),
                          (struct.pack(">I", 3) + b"a", "STREAM_TRUNCATED"),
                          (struct.pack(">I", f.FRAME_MAX + 1), "FRAME_BOUND"),
                          (b"\0" * 4, "CMD_STATUS_MISSING"),
                          (b"\0" * 4 + b"bad\n", "CMD_STATUS_MISSING"),
                          (b"\0" * 4 + b"x" * 129, "CMD_STATUS_MISSING")):
            self.error(code, f.FramedSubstream(io.BytesIO(raw), run).read)

    def test_bad_write(self):
        class BadWriter:
            def __init__(self, value):
                self.value = value

            def write(self, data):
                return self.value

        for value in (True, False, None, 0, -1, 100, "1"):
            self.error("WRITE_FAILED", f.FrameWriter(BadWriter(value)).write, b"x")

    def test_partial_write(self):
        class Partial(io.BytesIO):
            def write(self, data):
                return super().write(data[:1])
        out = Partial()
        writer = f.FrameWriter(out)
        writer.write(b"abc")
        writer.finish_stream()
        self.assertEqual(out.getvalue(), b"\0\0\0\3abc\0\0\0\0")
