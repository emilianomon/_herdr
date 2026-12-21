import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("ui_load", Path(__file__).with_name("ui-load.py"))
U = importlib.util.module_from_spec(spec)
spec.loader.exec_module(U)

# A cut `sample` report: 100 samples of the main thread, then another thread that must not count.
REPORT = """Call graph:
    100 Thread_1   DispatchQueue_1: com.apple.main-thread  (serial)
    + 100 start  (in dyld) + 6652  [0x1]
    +   40 __CFRunLoopServiceMachPort  (in CoreFoundation) + 160  [0x2]
    +   ! 40 mach_msg2_trap  (in libsystem_kernel.dylib) + 8  [0x3]
    +   50 gpui::window::Window::draw::hd8e2c811c44effa0  (in Herdr) + 1472  [0x4]
    +   ! 20 herdr_app::terminal::paint_grid::h0000000000000001  (in Herdr) + 1  [0x5]
    +   ! : 15 herdr_app::sprites::paint::h0000000000000002  (in Herdr) + 1  [0x6]
    +   ! : | 12 gpui::bounds_tree::BoundsTree$LT$U$GT$::insert::h4953bb6cffbbaf3d  (in Herdr) + 1  [0x7]
    +   ! 10 gpui::scene::Scene::replay::h5d27ba54ecbe375e  (in Herdr) + 1  [0x8]
    +   ! : 8 gpui::bounds_tree::BoundsTree$LT$U$GT$::insert::h4953bb6cffbbaf3d  (in Herdr) + 1  [0x9]
    +   ! : | 3 gpui::bounds_tree::BoundsTree$LT$U$GT$::insert::h4953bb6cffbbaf3d  (in Herdr) + 2  [0xa]
    +   10 gpui_shell::engine::quickjs::scheduler::schedule::_$u7b$$u7b$closure$u7d$$u7d$::h562f5760e21cbf6e  (in Herdr) + 1  [0xb]
    100 Thread_2: hc-reader
    + 100 gpui::window::Window::draw::hd8e2c811c44effa0  (in Herdr) + 1  [0xc]
    +   100 mach_msg2_trap  (in libsystem_kernel.dylib) + 8  [0xd]

Total number in stack (recursive counted multiple, when >=5):
"""


class SharesTests(unittest.TestCase):
    def test_main_thread_shares(self):
        got = U.shares(REPORT)
        self.assertEqual(got["samples"], 100)
        self.assertEqual(got["busy"], 60.0)
        self.assertEqual(got["draw"], 50.0)
        self.assertEqual(got["grid"], 20.0)
        self.assertEqual(got["sprites"], 15.0)
        self.assertEqual(got["replay"], 10.0)
        self.assertEqual(got["timers"], 10.0)
        self.assertEqual(got["events"], 0.0)

    def test_nested_frames_count_once(self):
        # BoundsTree under sprites (12) and under replay (8, with a nested 3 that must not add).
        self.assertEqual(U.shares(REPORT)["bounds"], 20.0)

    def test_other_threads_do_not_count(self):
        rows = U.main_rows(REPORT)
        self.assertEqual(rows[0][1], 100)
        self.assertFalse(any("hc-reader" in name for _, _, name in rows))
        self.assertEqual(U.inclusive(rows, "Window::draw"), 50)

    def test_main_thread_last_stops_at_the_totals(self):
        text = ("Call graph:\n    7 Thread_2: worker\n    + 7 start\n"
                "    10 Thread_1   DispatchQueue_1: com.apple.main-thread  (serial)\n"
                "    + 10 start  (in dyld) + 1  [0x1]\n"
                "    +   4 mach_msg2_trap  (in libsystem_kernel.dylib) + 8  [0x2]\n"
                "\nTotal number in stack (recursive counted multiple, when >=5):\n"
                "        9       gpui::window::Window::draw  (in Herdr) + 0  [0x3]\n")
        got = U.shares(text)
        self.assertEqual((got["samples"], got["busy"], got["draw"]), (10, 60.0, 0.0))

    def test_no_main_thread(self):
        self.assertIsNone(U.shares("Call graph:\n    5 Thread_9: worker\n    + 5 start\n"))

    def test_box_chars(self):
        self.assertEqual(U.box_chars("a─│b█ ■"), 3)


if __name__ == "__main__":
    unittest.main()
