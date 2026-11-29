use std::time::Duration;
use tauri::{Emitter, Manager, WebviewWindow};
use tokio::sync::mpsc;
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetWindow, IsWindowVisible, WindowFromPoint, GA_ROOT, GW_HWNDPREV,
    WM_DISPLAYCHANGE, WM_DPICHANGED, WM_NCDESTROY,
};

pub(crate) fn window_is_uncovered_at(
    window: &WebviewWindow,
    x: i32,
    y: i32,
) -> Result<bool, String> {
    let hwnd = window.hwnd().map_err(|error| error.to_string())?.0;
    if unsafe { IsWindowVisible(hwnd) } == 0 {
        return Ok(false);
    }
    let hit = unsafe { GetAncestor(WindowFromPoint(POINT { x, y }), GA_ROOT) };
    if hit.is_null() || hit == hwnd {
        return Ok(true);
    }

    // A click-through Island lets hit testing reach the window beneath it. Only a
    // hit above the Island should suppress hover. Bound the walk as windows can move.
    let mut above = hwnd;
    for _ in 0..256 {
        above = unsafe { GetWindow(above, GW_HWNDPREV) };
        if above.is_null() {
            return Ok(true);
        }
        if above == hit {
            return Ok(false);
        }
    }
    Ok(false)
}

pub(crate) fn watch(window: &WebviewWindow) -> Result<(), String> {
    let hwnd = window.hwnd().map_err(|error| error.to_string())?.0;
    let (sender, mut changes) = mpsc::channel::<()>(1);
    let sender = Box::into_raw(Box::new(sender));
    // Setup runs on the window's owning thread. WM_NCDESTROY releases this sender.
    if unsafe { SetWindowSubclass(hwnd, Some(display_event), 0, sender as usize) } == 0 {
        unsafe { drop(Box::from_raw(sender)) };
        return Err("Could not subscribe to Windows display changes".to_string());
    }

    let app = window.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        while changes.recv().await.is_some() {
            // Wait for Windows to apply the change before the webviews query the new geometry.
            tokio::time::sleep(Duration::from_millis(150)).await;
            let _ = changes.try_recv();
            let _ = app.emit("display-changed", ());
        }
    });
    Ok(())
}

unsafe extern "system" fn display_event(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    id: usize,
    sender: usize,
) -> LRESULT {
    let sender = sender as *mut mpsc::Sender<()>;
    match message {
        WM_DISPLAYCHANGE | WM_DPICHANGED => {
            let _ = unsafe { &*sender }.try_send(());
        }
        WM_NCDESTROY => unsafe {
            RemoveWindowSubclass(hwnd, Some(display_event), id);
            drop(Box::from_raw(sender));
        },
        _ => {}
    }
    unsafe { DefSubclassProc(hwnd, message, wparam, lparam) }
}
