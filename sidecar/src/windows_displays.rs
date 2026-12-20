use crate::InternalBrightness;
use ddc_hi::{Backend, Display, DisplayInfo, Handle};
use ddc_winapi::{Monitor, enumerate_monitors, get_physical_monitors_from_hmonitor};
use std::mem::size_of;
use windows::Win32::Graphics::Gdi::{
    DISPLAY_DEVICE_ACTIVE, DISPLAY_DEVICEW, EnumDisplayDevicesW, GetMonitorInfoW, HMONITOR,
    MONITORINFOEXW,
};
use windows::Win32::UI::WindowsAndMessaging::EDD_GET_DEVICE_INTERFACE_NAME;
use windows::core::PCWSTR;

// A WinAPI description such as "Generic PnP Monitor" is shared by many
// unrelated screens. The interface path identifies a particular output.
fn instance_id(path: &str) -> Option<String> {
    let path = path.strip_prefix(r"\\?\")?;
    let mut parts = path.split('#');
    let (kind, model, instance) = (parts.next()?, parts.next()?, parts.next()?);
    if !kind.eq_ignore_ascii_case("DISPLAY") || model.is_empty() || instance.is_empty() {
        return None;
    }
    let instance = format!(r"DISPLAY\{model}\{instance}").to_ascii_uppercase();
    Some(format!("winapi:{instance}"))
}

fn output_id(monitor: HMONITOR) -> Option<String> {
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
    // SAFETY: monitor comes from EnumDisplayMonitors. MONITORINFOEXW starts
    // with MONITORINFO and cbSize declares the full, live buffer.
    if !unsafe { GetMonitorInfoW(monitor, &mut info.monitorInfo) }.as_bool() {
        return None;
    }
    let mut id = None;
    let mut index = 0;
    loop {
        let mut device = DISPLAY_DEVICEW {
            cb: size_of::<DISPLAY_DEVICEW>() as u32,
            ..Default::default()
        };
        // SAFETY: szDevice is a NUL-terminated GDI name, and device is a
        // writable DISPLAY_DEVICEW for the duration of the call.
        if !unsafe {
            EnumDisplayDevicesW(
                PCWSTR(info.szDevice.as_ptr()),
                index,
                &mut device,
                EDD_GET_DEVICE_INTERFACE_NAME,
            )
        }
        .as_bool()
        {
            break;
        }
        index += 1;
        if !device.StateFlags.contains(DISPLAY_DEVICE_ACTIVE) {
            continue;
        }
        if id.is_some() {
            return None;
        } // ambiguous mirrored outputs
        let len = device.DeviceID.iter().position(|&c| c == 0)?;
        id = Some(instance_id(&String::from_utf16_lossy(
            &device.DeviceID[..len],
        ))?);
    }
    id
}

pub fn enumerate() -> Vec<Display> {
    let mut displays = Vec::new();
    for monitor in enumerate_monitors().unwrap_or_default() {
        let Ok(physical) = get_physical_monitors_from_hmonitor(monitor) else {
            continue;
        };
        let id = if physical.len() == 1 {
            output_id(HMONITOR(monitor.cast()))
        } else {
            None
        };
        for handle in physical {
            // SAFETY: each unique physical handle is moved into the owner
            // whose Drop implementation releases it via DestroyPhysicalMonitor.
            let ddc = unsafe { Monitor::new(handle) };
            let info = DisplayInfo::new(
                Backend::WinApi,
                id.clone().unwrap_or_else(|| ddc.description()),
            );
            displays.push(Display::new(Handle::WinApi(ddc), info));
        }
    }
    displays
}

// Keep the physical DDC indexes intact. Replace matching entries in place
// and append only WMI-only panels. A model name alone is never a match.
pub fn panel_slots(ids: &[&str], panels: &[InternalBrightness]) -> Vec<usize> {
    let mut next = ids.len();
    let mut slots = Vec::new();
    for panel in panels {
        let name = &panel.instance_name;
        let instance = name
            .rsplit_once('_')
            .filter(|(_, n)| n.parse::<u32>().is_ok())
            .map_or(name.as_str(), |(instance, _)| instance);
        let mut matches = ids.iter().enumerate().filter(|(_, id)| {
            id.strip_prefix("winapi:")
                .is_some_and(|id| id.eq_ignore_ascii_case(instance))
        });
        if let Some((index, _)) = matches.next()
            && matches.next().is_none()
            && !slots.contains(&index)
        {
            slots.push(index);
        } else {
            slots.push(next);
            next += 1;
        }
    }
    slots
}

#[cfg(test)]
mod tests {
    use super::*;

    fn panel(name: &str) -> InternalBrightness {
        InternalBrightness {
            instance_name: name.into(),
            current_brightness: 50,
        }
    }

    #[test]
    fn aliases_only_the_matching_screen_even_with_identical_models() {
        let id = instance_id(r"\\?\DISPLAY#AUO26A9#4&123&0&UID1#{abc}").unwrap();
        let other = instance_id(r"\\?\DISPLAY#AUO26A9#4&123&0&UID2#{abc}").unwrap();
        let panels = [panel(r"DISPLAY\auo26a9\4&123&0&UID1_0")];
        assert_eq!(panel_slots(&[&id], &panels), [0]);
        assert_eq!(panel_slots(&[&other, &id], &panels), [1]);
        assert_eq!(panel_slots(&[&id, &other], &panels), [0]);
        assert_eq!(panel_slots(&[&other], &panels), [1]);
        assert_eq!(panel_slots(&[&id, &id], &panels), [2]);
    }

    #[test]
    fn keeps_unmatched_panels_and_generic_monitors_separate() {
        let panels = [panel(r"DISPLAY\ABC\UID1_0"), panel(r"DISPLAY\ABC\UID2_0")];
        assert_eq!(panel_slots(&["Generic PnP Monitor"], &panels), [1, 2]);
        assert_eq!(panel_slots(&[], &panels), [0, 1]);
        assert!(instance_id("Generic PnP Monitor").is_none());
        assert!(instance_id(r"\\?\DISPLAY#ABC##{abc}").is_none());
    }
}
