use ddc_hi::{Ddc, Display};
use hidapi::{HidApi, HidDevice};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::env;
use std::process::ExitCode;
use std::time::{Duration, Instant};
mod input_detection;
mod network_stats;
#[cfg(target_os = "windows")]
use wmi::WMIConnection;
#[cfg(target_os = "windows")]
mod current_media;
#[cfg(target_os = "linux")]
mod current_media_linux;
#[cfg(target_os = "macos")]
mod current_media_macos;
#[cfg(target_os = "linux")]
mod linux_internal;
#[cfg(target_os = "windows")]
mod system_audio;
#[cfg(target_os = "windows")]
mod windows_displays;

const LG_VENDOR_ID: u16 = 0x043e;
const LG_PRODUCT_ID: u16 = 0x9a39;
const REPORT_SIZE: usize = 64;
const DDC_DESTINATION: u8 = 0x6e;

#[derive(Debug, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    NetworkStats,
    CurrentMedia {
        #[serde(default)]
        include_artwork: bool,
    },
    ControlMedia {
        source_app_id: String,
        action: String,
        position_ms: Option<i64>,
        enabled: Option<bool>,
        repeat_mode: Option<String>,
    },
    Probe {
        transport: Transport,
    },
    Enumerate,
    InputInfo {
        display: usize,
        display_id: Option<String>,
    },
    PowerInfo {
        display: usize,
        display_id: Option<String>,
    },
    Get {
        transport: Transport,
        display: usize,
        display_id: Option<String>,
        vcp: u8,
    },
    Set {
        transport: Transport,
        display: usize,
        display_id: Option<String>,
        vcp: u8,
        value: u16,
    },
    Input {
        transport: Transport,
        source: InputSource,
    },
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Transport {
    NativeDdc,
    LgHidDdc,
    InternalPanel,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
enum InputSource {
    Dp1,
    Dp2,
    Hdmi1,
    Hdmi2,
    Usbc,
}

#[derive(Debug, Serialize)]
struct Response {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[cfg(target_os = "windows")]
#[derive(Deserialize)]
#[serde(rename = "WmiMonitorBrightness")]
#[serde(rename_all = "PascalCase")]
struct InternalBrightness {
    instance_name: String,
    current_brightness: u8,
}

#[cfg(target_os = "windows")]
#[derive(Deserialize)]
#[serde(rename = "WmiMonitorBrightnessMethods")]
#[serde(rename_all = "PascalCase")]
struct InternalBrightnessMethods {
    #[serde(rename = "__Path")]
    object_path: String,
    instance_name: String,
}

#[cfg(target_os = "windows")]
#[derive(Serialize)]
#[serde(rename_all = "PascalCase")]
struct InternalBrightnessInput {
    timeout: u32,
    brightness: u8,
}

impl Response {
    fn success(result: Value) -> Self {
        Self {
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    fn failure(error: impl Into<String>) -> Self {
        Self {
            ok: false,
            result: None,
            error: Some(error.into()),
        }
    }
}

fn native_displays() -> Vec<Display> {
    #[cfg(target_os = "windows")]
    return windows_displays::enumerate();
    #[cfg(not(target_os = "windows"))]
    Display::enumerate()
}

#[cfg(target_os = "windows")]
fn internal_brightness_displays() -> Result<Vec<InternalBrightness>, String> {
    let connection = WMIConnection::with_namespace_path("ROOT\\WMI")
        .map_err(|error| format!("WMI initialization failed: {error}"))?;
    connection
        .raw_query(
            "SELECT InstanceName, CurrentBrightness FROM WmiMonitorBrightness WHERE Active = TRUE",
        )
        .map_err(|error| format!("WMI brightness enumeration failed: {error}"))
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
fn internal_brightness_displays() -> Result<Vec<()>, String> {
    Err("internal-panel brightness is only available on Windows and Linux".into())
}

fn internal_probe() -> Result<Value, String> {
    #[cfg(target_os = "windows")]
    {
        let displays = internal_brightness_displays()?;
        Ok(json!({ "transport": "internal-panel", "count": displays.len() }))
    }
    #[cfg(target_os = "linux")]
    {
        linux_internal::probe()
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        Err("internal-panel brightness is only available on Windows and Linux".into())
    }
}

#[cfg(target_os = "windows")]
fn internal_brightness_display(
    display: usize,
    id: Option<&str>,
) -> Result<InternalBrightness, String> {
    if display == 0 {
        return Err("display indexes start at 1".into());
    }
    let panels = internal_brightness_displays()?;
    let index = if let Some(id) = id {
        panels
            .iter()
            .position(|panel| id.strip_prefix("internal-panel:") == Some(&panel.instance_name))
    } else {
        let native = native_displays();
        let ids: Vec<_> = native.iter().map(|d| d.info.id.as_str()).collect();
        windows_displays::panel_slots(&ids, &panels)
            .iter()
            .position(|&slot| slot == display - 1)
    };
    index
        .and_then(|index| panels.into_iter().nth(index))
        .ok_or_else(|| format!("internal panel {display} was not found"))
}

#[cfg(target_os = "windows")]
fn internal_get(display: usize, id: Option<&str>, vcp: u8) -> Result<Value, String> {
    if !matches!(vcp, 0x10 | 0x62 | 0x8d) {
        return Err("internal-panel does not support this control".into());
    }
    let panel = internal_brightness_display(display, id)?;
    if vcp != 0x10 {
        return system_audio::access(vcp, None);
    }
    Ok(json!({
        "driver": "wmi",
        "id": panel.instance_name,
        "vcp": 0x10,
        "maximum": 100,
        "current": panel.current_brightness
    }))
}

#[cfg(target_os = "windows")]
fn internal_set(display: usize, id: Option<&str>, vcp: u8, value: u16) -> Result<Value, String> {
    if !matches!(vcp, 0x10 | 0x62 | 0x8d) {
        return Err("internal-panel does not support this control".into());
    }
    if vcp != 0x10 {
        internal_brightness_display(display, id)?;
        return system_audio::access(vcp, Some(value));
    }
    if value > 100 {
        return Err("internal-panel brightness must be 0-100".into());
    }
    let brightness =
        u8::try_from(value).map_err(|_| "internal-panel brightness must be 0-100".to_string())?;
    let panel = internal_brightness_display(display, id)?;
    let connection = WMIConnection::with_namespace_path("ROOT\\WMI")
        .map_err(|error| format!("WMI initialization failed: {error}"))?;
    let methods: Vec<InternalBrightnessMethods> = connection
        .raw_query(
            "SELECT __Path, InstanceName FROM WmiMonitorBrightnessMethods WHERE Active = TRUE",
        )
        .map_err(|error| format!("WMI brightness methods enumeration failed: {error}"))?;
    let method = methods
        .into_iter()
        .find(|candidate| candidate.instance_name == panel.instance_name)
        .ok_or_else(|| "WMI brightness method was not found for this internal panel".to_string())?;
    let () = connection
        .exec_instance_method::<InternalBrightnessMethods, _>(
            &method.object_path,
            "WmiSetBrightness",
            InternalBrightnessInput {
                timeout: 0,
                brightness,
            },
        )
        .map_err(|error| format!("WMI SetBrightness failed: {error}"))?;
    Ok(json!({ "vcp": 0x10, "value": value, "acknowledged": true }))
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
fn internal_get(_display: usize, _id: Option<&str>, _vcp: u8) -> Result<Value, String> {
    Err("internal-panel brightness is only available on Windows and Linux".into())
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
fn internal_set(
    _display: usize,
    _id: Option<&str>,
    _vcp: u8,
    _value: u16,
) -> Result<Value, String> {
    Err("internal-panel brightness is only available on Windows and Linux".into())
}

fn native_display(display: usize, display_id: Option<&str>) -> Result<Display, String> {
    #[cfg(target_os = "linux")]
    if let Some(id) = display_id {
        use std::os::unix::fs::{FileTypeExt, MetadataExt};
        for entry in std::fs::read_dir("/dev").map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;
            if !entry.file_name().to_string_lossy().starts_with("i2c-") {
                continue;
            }
            let metadata = entry.metadata().map_err(|error| error.to_string())?;
            if metadata.file_type().is_char_device() && metadata.rdev().to_string() == id {
                let handle =
                    ddc_i2c::from_i2c_device(entry.path()).map_err(|error| error.to_string())?;
                return Ok(Display::new(
                    ddc_hi::Handle::I2cDevice(handle),
                    ddc_hi::DisplayInfo::new(ddc_hi::Backend::I2cDevice, id.into()),
                ));
            }
        }
        return Err(format!("display ID {id} was not found"));
    }
    #[cfg(target_os = "windows")]
    if let Some(id) = display_id {
        return native_displays()
            .into_iter()
            .find(|d| d.info.id == id)
            .ok_or_else(|| format!("display ID {id} was not found"));
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    let _ = display_id;
    if display == 0 {
        return Err("display indexes start at 1".into());
    }
    native_displays()
        .into_iter()
        .nth(display - 1)
        .ok_or_else(|| format!("display {display} was not found"))
}

fn native_get(display: usize, display_id: Option<&str>, vcp: u8) -> Result<Value, String> {
    let mut display = native_display(display, display_id)?;
    let value = display
        .handle
        .get_vcp_feature(vcp)
        .map_err(|error| format!("DDC/CI Get VCP 0x{vcp:02x} failed: {error}"))?;
    Ok(json!({
        "driver": display.info.backend.to_string(),
        "id": display.info.id,
        "vcp": vcp,
        "maximum": value.maximum(),
        "current": value.value()
    }))
}

fn native_input_info(display: usize, display_id: Option<&str>) -> Result<Value, String> {
    native_feature_info(display, display_id, 0x60)
}

fn native_feature_info(
    display: usize,
    display_id: Option<&str>,
    feature: u8,
) -> Result<Value, String> {
    let mut display = native_display(display, display_id)?;
    let capability = display.handle.capabilities_string().ok().and_then(|bytes| {
        if feature == 0x60 {
            input_detection::input_capability(&bytes)
        } else {
            input_detection::feature_capability(&bytes, feature)
        }
    });
    let supported = capability.as_ref().map(|(supported, _)| *supported);
    // A few portable panels return their brightness for every VCP opcode.
    // Never interpret that reply as an input if capabilities exclude 0x60.
    let current = if supported == Some(false) {
        None
    } else {
        display
            .handle
            .get_vcp_feature(feature)
            .ok()
            .map(|value| value.value())
    };
    Ok(json!({
        "supported": supported,
        "values": capability.map(|(_, values)| values).unwrap_or_default(),
        "current": current
    }))
}

fn native_set(
    display: usize,
    display_id: Option<&str>,
    vcp: u8,
    value: u16,
) -> Result<Value, String> {
    let mut display = native_display(display, display_id)?;
    display
        .handle
        .set_vcp_feature(vcp, value)
        .map_err(|error| format!("DDC/CI Set VCP 0x{vcp:02x} failed: {error}"))?;
    Ok(json!({ "vcp": vcp, "value": value, "acknowledged": true }))
}

fn lg_device() -> Result<HidDevice, String> {
    let api = HidApi::new().map_err(|error| format!("HID initialization failed: {error}"))?;
    // macOS opens HID devices exclusively by default. LG Monitor Controls is a
    // shared vendor interface, and exclusive open can be rejected by IOKit or
    // prevent the display's own software from using it.
    #[cfg(target_os = "macos")]
    api.set_open_exclusive(false);
    api.open(LG_VENDOR_ID, LG_PRODUCT_ID)
        .map_err(|error| format!("LG Monitor Controls HID 043e:9a39 is not connected: {error}"))
}

fn hid_write(device: &HidDevice, report: &[u8; REPORT_SIZE]) -> Result<(), String> {
    let mut wire = [0_u8; REPORT_SIZE + 1];
    wire[1..].copy_from_slice(report);
    let written = device
        .write(&wire)
        .map_err(|error| format!("LG HID write failed: {error}"))?;
    if written != wire.len() {
        return Err(format!(
            "LG HID write was truncated: {written}/{} bytes",
            wire.len()
        ));
    }
    Ok(())
}

fn response_payload<'a>(buffer: &'a [u8], length: usize) -> &'a [u8] {
    let payload = &buffer[..length.min(buffer.len())];
    if payload.len() > REPORT_SIZE && payload[0] == 0 {
        &payload[1..]
    } else {
        payload
    }
}

fn validate_get_response(report: &[u8], opcode: u8) -> Result<(u16, u16), String> {
    if report.len() < 15 || report[6] != 0x02 {
        return Err("LG HID response is not a DDC/CI Get VCP reply".into());
    }
    if report[7] != 0 {
        return Err(format!(
            "LG HID DDC/CI Get VCP failed with result 0x{:02x}",
            report[7]
        ));
    }
    if report[8] != opcode {
        return Err("LG HID response opcode does not match request".into());
    }
    let ddc_length = usize::from(report[5] & 0x7f);
    let end = 5_usize
        .checked_add(ddc_length)
        .and_then(|value| value.checked_add(2))
        .ok_or_else(|| "LG HID response length overflow".to_string())?;
    if end > report.len() {
        return Err("LG HID response is truncated".into());
    }
    let checksum = report[5..end]
        .iter()
        .fold(DDC_DESTINATION ^ 0x50, |current, byte| current ^ byte);
    if checksum != 0 {
        return Err(format!(
            "LG HID response checksum failed with 0x{checksum:02x}"
        ));
    }
    Ok((
        u16::from_be_bytes([report[10], report[11]]),
        u16::from_be_bytes([report[12], report[13]]),
    ))
}

fn lg_exchange(
    source: u8,
    opcode: u8,
    payload: &[u8],
    expected_length: u8,
    response_required: bool,
) -> Result<Option<(u16, u16)>, String> {
    if payload.len() > 52 {
        return Err("invalid HID DDC request".into());
    }
    let device = lg_device()?;
    let mut report = [0_u8; REPORT_SIZE];
    report[..8].copy_from_slice(&[0x08, 0x01, 0x55, 0x03, 0x00, 0x00, 0x03, 0x37]);
    let mut ddc = Vec::with_capacity(payload.len() + 3);
    ddc.push(source);
    ddc.push(0x80 | u8::try_from(payload.len()).map_err(|_| "DDC payload is too long")?);
    ddc.extend_from_slice(payload);
    let checksum = ddc
        .iter()
        .fold(DDC_DESTINATION, |current, byte| current ^ byte);
    ddc.push(checksum);
    report[4] = u8::try_from(ddc.len()).map_err(|_| "DDC frame is too long")?;
    report[8..8 + ddc.len()].copy_from_slice(&ddc);
    hid_write(&device, &report)?;

    report[1] = 0x02;
    report[3] = 0x04;
    report[4] = expected_length;
    report[6] = 0x0b;
    hid_write(&device, &report)?;
    if !response_required {
        return Ok(None);
    }

    let deadline = Instant::now() + Duration::from_millis(650);
    let mut buffer = [0_u8; REPORT_SIZE + 1];
    while Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let timeout = i32::try_from(remaining.as_millis().max(1)).unwrap_or(650);
        let length = device
            .read_timeout(&mut buffer, timeout)
            .map_err(|error| format!("LG HID read failed: {error}"))?;
        if length == 0 {
            continue;
        }
        let response = response_payload(&buffer, length);
        if response.len() >= 9 && response[8] == opcode {
            return validate_get_response(response, opcode).map(Some);
        }
    }
    Err("LG HID response timed out".into())
}

fn lg_get(vcp: u8) -> Result<Value, String> {
    let payload = [0x01, vcp];
    let (maximum, current) = lg_exchange(0x51, vcp, &payload, 0x0b, true)?
        .ok_or_else(|| "LG HID did not return a value".to_string())?;
    Ok(json!({ "vcp": vcp, "maximum": maximum, "current": current }))
}

fn lg_set(vcp: u8, value: u16) -> Result<Value, String> {
    let [high, low] = value.to_be_bytes();
    let payload = [0x03, vcp, high, low];
    lg_exchange(0x51, vcp, &payload, 0x0b, false)?;
    Ok(json!({ "vcp": vcp, "value": value, "acknowledged": true }))
}

fn lg_input(source: InputSource) -> Result<Value, String> {
    let value: u16 = match source {
        InputSource::Dp1 => 0xd0,
        InputSource::Dp2 => 0xd1,
        InputSource::Hdmi1 => 0x90,
        InputSource::Hdmi2 => 0x91,
        InputSource::Usbc => 0xd2,
    };
    let [high, low] = value.to_be_bytes();
    let payload = [0x03, 0xf4, high, low];
    lg_exchange(0x50, 0xf4, &payload, 0x26, false)?;
    Ok(json!({ "vcp": 0xf4, "value": value, "acknowledged": true }))
}

fn execute(request: Request) -> Result<Value, String> {
    match request {
        Request::NetworkStats => network_stats::get(),
        Request::CurrentMedia { include_artwork } => {
            #[cfg(target_os = "windows")]
            {
                current_media::get(include_artwork)
            }
            #[cfg(target_os = "linux")]
            {
                current_media_linux::get(include_artwork)
            }
            #[cfg(target_os = "macos")]
            {
                current_media_macos::get(include_artwork)
            }
        }
        Request::ControlMedia {
            source_app_id,
            action,
            position_ms,
            enabled,
            repeat_mode,
        } => {
            #[cfg(target_os = "windows")]
            {
                current_media::control(
                    &source_app_id,
                    &action,
                    position_ms,
                    enabled,
                    repeat_mode.as_deref(),
                )
            }
            #[cfg(target_os = "linux")]
            {
                current_media_linux::control(
                    &source_app_id,
                    &action,
                    position_ms,
                    enabled,
                    repeat_mode.as_deref(),
                )
            }
            #[cfg(target_os = "macos")]
            {
                current_media_macos::control(
                    &source_app_id,
                    &action,
                    position_ms,
                    enabled,
                    repeat_mode.as_deref(),
                )
            }
        }
        Request::Probe {
            transport: Transport::NativeDdc,
        } => {
            let displays = native_displays();
            let count = displays.len();
            #[cfg(target_os = "windows")]
            let count = {
                let ids: Vec<_> = displays.iter().map(|d| d.info.id.as_str()).collect();
                let panels = internal_brightness_displays().unwrap_or_default();
                count
                    - windows_displays::panel_slots(&ids, &panels)
                        .iter()
                        .filter(|&&slot| slot < count)
                        .count()
            };
            Ok(json!({ "transport": "native-ddc", "count": count }))
        }
        Request::Probe {
            transport: Transport::LgHidDdc,
        } => {
            lg_device()?;
            Ok(
                json!({ "transport": "lg-hid-ddc", "vendor_id": LG_VENDOR_ID, "product_id": LG_PRODUCT_ID }),
            )
        }
        Request::Probe {
            transport: Transport::InternalPanel,
        } => internal_probe(),
        Request::Enumerate => {
            let native = native_displays();
            let mut displays: Vec<Value> = native
                .into_iter()
                .enumerate()
                .map(|(index, display)| {
                    let (connector, connection_type) =
                        input_detection::display_connection(&display.info);
                    json!({
                        "display": index + 1,
                        "driver": display.info.backend.to_string(),
                        "id": display.info.id,
                        "manufacturer": display.info.manufacturer_id,
                        "model": display.info.model_name,
                        "connector": connector,
                        "connection_type": connection_type
                    })
                })
                .collect();
            #[cfg(target_os = "windows")]
            {
                let panels = internal_brightness_displays().unwrap_or_default();
                let ids: Vec<_> = displays
                    .iter()
                    .map(|d| d["id"].as_str().unwrap_or_default())
                    .collect();
                let slots = windows_displays::panel_slots(&ids, &panels);
                for (slot, panel) in slots.into_iter().zip(panels) {
                    let model = panel
                        .instance_name
                        .split('\\')
                        .nth(1)
                        .filter(|value| !value.is_empty())
                        .unwrap_or("Internal Panel");
                    let entry = json!({
                        "display": slot + 1,
                        "driver": "wmi",
                        "id": format!("internal-panel:{}", panel.instance_name),
                        "model": model,
                        "system": "windows",
                        "transport": "internal-panel"
                    });
                    if slot < displays.len() {
                        displays[slot] = entry;
                    } else {
                        displays.push(entry);
                    }
                }
            }
            #[cfg(target_os = "linux")]
            {
                let next_display = displays.len() + 1;
                let mut appended_count = 0;
                for panel in linux_internal::panels() {
                    if let Some(index) = panel.native_display {
                        if let Some(display) = displays.get_mut(index - 1) {
                            if let Some(display) = display.as_object_mut() {
                                display.insert("driver".into(), "sysfs-backlight".into());
                                display.insert("system".into(), "linux".into());
                                display.insert("transport".into(), "internal-panel".into());
                            }
                        }
                        continue;
                    }
                    appended_count += 1;
                    displays.push(json!({
                        "display": next_display + appended_count - 1,
                        "driver": "sysfs-backlight",
                        "id": panel.id,
                        "system": "linux",
                        "transport": "internal-panel"
                    }));
                }
            }
            Ok(Value::Array(displays))
        }
        Request::InputInfo {
            display,
            display_id,
        } => native_input_info(display, display_id.as_deref()),
        Request::PowerInfo {
            display,
            display_id,
        } => native_feature_info(display, display_id.as_deref(), 0xd6),
        Request::Get {
            transport: Transport::NativeDdc,
            display,
            display_id,
            vcp,
        } => native_get(display, display_id.as_deref(), vcp),
        Request::Get {
            transport: Transport::InternalPanel,
            display,
            display_id,
            vcp,
        } => {
            #[cfg(target_os = "linux")]
            {
                linux_internal::get(display, display_id.as_deref(), vcp)
            }
            #[cfg(not(target_os = "linux"))]
            {
                internal_get(display, display_id.as_deref(), vcp)
            }
        }
        Request::Get {
            transport: Transport::LgHidDdc,
            vcp,
            ..
        } => lg_get(vcp),
        Request::Set {
            transport: Transport::NativeDdc,
            display,
            display_id,
            vcp,
            value,
        } => native_set(display, display_id.as_deref(), vcp, value),
        Request::Set {
            transport: Transport::InternalPanel,
            display,
            display_id,
            value,
            vcp,
        } => {
            #[cfg(target_os = "linux")]
            {
                linux_internal::set(display, display_id.as_deref(), vcp, value)
            }
            #[cfg(not(target_os = "linux"))]
            {
                internal_set(display, display_id.as_deref(), vcp, value)
            }
        }
        Request::Set {
            transport: Transport::LgHidDdc,
            vcp,
            value,
            ..
        } => lg_set(vcp, value),
        Request::Input {
            transport: Transport::LgHidDdc,
            source,
        } => lg_input(source),
        Request::Input {
            transport: Transport::NativeDdc,
            ..
        } => Err("native input changes use Set VCP 0x60".into()),
        Request::Input {
            transport: Transport::InternalPanel,
            ..
        } => Err("internal-panel does not support input switching".into()),
    }
}

fn main() -> ExitCode {
    let request = match env::args().nth(1) {
        Some(raw) if raw.len() <= 2048 => serde_json::from_str::<Request>(&raw)
            .map_err(|error| format!("invalid request: {error}")),
        Some(_) => Err("request is too large".into()),
        None => Err("one JSON request argument is required".into()),
    };
    let response = match request.and_then(execute) {
        Ok(result) => Response::success(result),
        Err(error) => Response::failure(error),
    };
    println!(
        "{}",
        serde_json::to_string(&response).expect("response serialization cannot fail")
    );
    if response.ok {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn optional_stable_ids_preserve_legacy_requests() {
        assert!(
            serde_json::from_str::<Request>(
                r#"{"operation":"get","transport":"native-ddc","display":1,"vcp":16}"#
            )
            .is_ok()
        );
        assert!(serde_json::from_str::<Request>(r#"{"operation":"set","transport":"native-ddc","display":1,"display_id":"22799","vcp":16,"value":50}"#).is_ok());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn unknown_stable_id_never_falls_back_to_another_display() {
        assert!(native_display(1, Some("missing-display")).is_err());
        assert!(linux_internal::get(1, Some("missing-display"), 0x10).is_err());
    }

    #[test]
    fn parses_known_good_lg_reply() {
        let report = [
            0x0f, 0x02, 0x55, 0x00, 0x6e, 0x88, 0x02, 0x00, 0x10, 0x00, 0x00, 0x64, 0x00, 0x64,
            0xa4,
        ];
        assert_eq!(validate_get_response(&report, 0x10).unwrap(), (100, 100));
    }

    #[test]
    fn rejects_ddc_failure_reply_instead_of_returning_zero() {
        let mut report = [
            0x0f, 0x02, 0x55, 0x00, 0x6e, 0x88, 0x02, 0x01, 0x10, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00,
        ];
        report[14] = report[5..14]
            .iter()
            .fold(DDC_DESTINATION ^ 0x50, |current, byte| current ^ byte);
        assert!(validate_get_response(&report, 0x10).is_err());
    }
}
