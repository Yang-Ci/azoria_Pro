//! X11 pointer location and input shape for the transparent island window.
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use eframe::egui;
use std::ffi::{c_char, c_int, c_long, c_uint, c_ulong, c_void};
use std::time::{Duration, Instant};

#[repr(C)]
#[derive(Clone, Copy, PartialEq, Eq)]
struct Rectangle { x: i16, y: i16, width: u16, height: u16 }

#[repr(C)]
struct ClientMessage { kind: c_int, serial: c_ulong, send_event: c_int, display: *mut c_void,
    window: c_ulong, message_type: c_ulong, format: c_int, data: [c_long; 5] }
#[repr(C)]
union Event { client: std::mem::ManuallyDrop<ClientMessage>, pad: [c_long; 24] }

#[link(name = "X11")]
unsafe extern "C" {
    fn XOpenDisplay(name: *const c_char) -> *mut c_void;
    fn XCloseDisplay(display: *mut c_void) -> c_int;
    fn XDefaultRootWindow(display: *mut c_void) -> c_ulong;
    fn XQueryPointer(display: *mut c_void, window: c_ulong, root: *mut c_ulong,
        child: *mut c_ulong, root_x: *mut c_int, root_y: *mut c_int,
        win_x: *mut c_int, win_y: *mut c_int, mask: *mut c_uint) -> c_int;
    fn XFlush(display: *mut c_void) -> c_int;
    fn XInternAtom(display: *mut c_void, name: *const c_char, only_if_exists: c_int) -> c_ulong;
    fn XChangeProperty(display: *mut c_void, window: c_ulong, property: c_ulong, kind: c_ulong,
        format: c_int, mode: c_int, data: *const u8, count: c_int) -> c_int;
    fn XGetWindowProperty(display: *mut c_void, window: c_ulong, property: c_ulong,
        offset: c_long, length: c_long, delete: c_int, requested_type: c_ulong,
        actual_type: *mut c_ulong, actual_format: *mut c_int, count: *mut c_ulong,
        bytes_after: *mut c_ulong, data: *mut *mut u8) -> c_int;
    fn XFree(data: *mut c_void) -> c_int;
    fn XSendEvent(display: *mut c_void, window: c_ulong, propagate: c_int, mask: c_long, event: *mut Event) -> c_int;
}
#[link(name = "Xext")]
unsafe extern "C" {
    fn XShapeCombineRectangles(display: *mut c_void, window: c_ulong, kind: c_int,
        x: c_int, y: c_int, rects: *mut Rectangle, count: c_int, op: c_int, ordering: c_int);
}

pub struct Window { fullscreen: std::sync::mpsc::Receiver<bool>, display: *mut c_void, window: c_ulong, last: Vec<Rectangle>, next_state_check: Instant }
impl Window {
    pub fn new(cc: &eframe::CreationContext<'_>) -> Option<Self> {
        let window = match cc.window_handle().ok()?.as_raw() {
            RawWindowHandle::Xlib(handle) => handle.window,
            RawWindowHandle::Xcb(handle) => handle.window.get() as c_ulong,
            _ => return None,
        };
        let display = unsafe { XOpenDisplay(std::ptr::null()) };
        if display.is_null() { return None; }
        // egui-winit currently applies `with_taskbar(false)` only on Windows.
        // Set the X11 EWMH hints before mapping so GNOME does not add another dock entry.
        unsafe {
            let state = XInternAtom(display, c"_NET_WM_STATE".as_ptr(), 0);
            let hints = [XInternAtom(display, c"_NET_WM_STATE_SKIP_TASKBAR".as_ptr(), 0),
                XInternAtom(display, c"_NET_WM_STATE_SKIP_PAGER".as_ptr(), 0),
                XInternAtom(display, c"_NET_WM_STATE_ABOVE".as_ptr(), 0)];
            XChangeProperty(display, window, state, 4, 32, 2, hints.as_ptr().cast(), hints.len() as c_int);
            XFlush(display);
        }
        Some(Self { fullscreen: crate::linux_fullscreen::watch(window as u32), display, window, last: Vec::new(), next_state_check: Instant::now() })
    }
    pub fn fullscreen_change(&self) -> Option<bool> {
        self.fullscreen.try_iter().last()
    }
    // A window manager can discard pre-map hints (or lose them after restarting).
    // Ask it to restore missing states once the window is mapped, and recheck later.
    fn ensure_window_state(&mut self) {
        if Instant::now() < self.next_state_check { return; }
        self.next_state_check = Instant::now() + Duration::from_secs(2);
        unsafe {
            let state = XInternAtom(self.display, c"_NET_WM_STATE".as_ptr(), 0);
            let hints = [XInternAtom(self.display, c"_NET_WM_STATE_SKIP_TASKBAR".as_ptr(), 0),
                XInternAtom(self.display, c"_NET_WM_STATE_SKIP_PAGER".as_ptr(), 0),
                XInternAtom(self.display, c"_NET_WM_STATE_ABOVE".as_ptr(), 0)];
            let (mut kind, mut format, mut count, mut remaining, mut data) = (0, 0, 0, 0, std::ptr::null_mut());
            let result = XGetWindowProperty(self.display, self.window, state, 0, 1024, 0, 4,
                &mut kind, &mut format, &mut count, &mut remaining, &mut data);
            if result != 0 { return; }
            let current = if kind == 4 && format == 32 && !data.is_null() {
                std::slice::from_raw_parts(data.cast::<c_ulong>(), count as usize).to_vec()
            } else { Vec::new() };
            if !data.is_null() { XFree(data.cast()); }
            let missing: Vec<_> = hints.into_iter().filter(|hint| !current.contains(hint)).collect();
            for pair in missing.chunks(2) {
                let mut event = Event { pad: [0; 24] };
                event.client = std::mem::ManuallyDrop::new(ClientMessage {
                    kind: 33, serial: 0, send_event: 1, display: self.display, window: self.window,
                    message_type: state, format: 32,
                    data: [1, pair[0] as c_long, pair.get(1).copied().unwrap_or(0) as c_long, 1, 0],
                });
                XSendEvent(self.display, XDefaultRootWindow(self.display), 0, (1 << 19) | (1 << 20), &mut event);
            }
            if !missing.is_empty() { XFlush(self.display); }
        }
    }
    // Query window-local coordinates even when the pointer is outside the input
    // shape. GNOME may have moved our window below its panel after mapping.
    pub fn cursor(&self, scale: f32) -> Option<(egui::Pos2, f32, bool)> {
        let (mut root, mut child, mut x, mut y, mut wx, mut wy, mut mask) = (0, 0, 0, 0, 0, 0, 0);
        let ok = unsafe { XQueryPointer(self.display, self.window, &mut root,
            &mut child, &mut x, &mut y, &mut wx, &mut wy, &mut mask) };
        (ok != 0).then_some((egui::pos2(wx as f32 / scale, wy as f32 / scale),
            (y - wy) as f32 / scale, mask & 0x700 != 0))
    }
    pub fn update(&mut self, hit: egui::Rect, notice: Option<egui::Rect>, scale: f32) {
        self.ensure_window_state();
        let rect = |r: egui::Rect| Rectangle {
            x: (r.left() * scale).round().clamp(i16::MIN as f32, i16::MAX as f32) as i16,
            y: (r.top() * scale).round().clamp(i16::MIN as f32, i16::MAX as f32) as i16,
            width: (r.width() * scale).round().clamp(0.0, u16::MAX as f32) as u16,
            height: (r.height() * scale).round().clamp(0.0, u16::MAX as f32) as u16,
        };
        // Keep a zero-sized rectangle for the very first hidden frame so the
        // default, full-window input shape is replaced immediately.
        let mut rects = vec![if hit.is_positive() { rect(hit) } else {
            Rectangle { x: 0, y: 0, width: 0, height: 0 }
        }];
        if let Some(notice) = notice { rects.push(rect(notice)); }
        if self.last != rects {
            unsafe { XShapeCombineRectangles(self.display, self.window, 2, 0, 0,
                rects.as_mut_ptr(), rects.len() as c_int, 0, 0); XFlush(self.display); }
            self.last = rects;
        }
    }
}
impl Drop for Window { fn drop(&mut self) { unsafe { XCloseDisplay(self.display); } } }
