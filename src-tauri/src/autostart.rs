const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const VALUE_NAME: &str = "AudioDesk";

fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

pub fn command_line(silent: bool) -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    if silent {
        Some(format!("\"{}\" --silent", exe.display()))
    } else {
        Some(format!("\"{}\"", exe.display()))
    }
}

pub fn set(enabled: bool, silent: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::{
            Foundation::ERROR_FILE_NOT_FOUND,
            System::Registry::{
                RegCloseKey, RegDeleteValueW, RegOpenKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER,
                KEY_SET_VALUE, REG_SZ,
            },
        };
        let name = to_wide(VALUE_NAME);
        let mut key: HKEY = std::ptr::null_mut();
        let status = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                to_wide(RUN_KEY).as_ptr(),
                0,
                KEY_SET_VALUE,
                &mut key,
            )
        };
        if status != 0 {
            return Err("无法打开开机启动注册表项".into());
        }
        let result = if enabled {
            let cmd = command_line(silent).ok_or("无法获取程序路径")?;
            let data = to_wide(&cmd);
            unsafe {
                RegSetValueExW(
                    key,
                    name.as_ptr(),
                    0,
                    REG_SZ,
                    data.as_ptr() as *const u8,
                    (data.len() * 2) as u32,
                )
            }
        } else {
            unsafe { RegDeleteValueW(key, name.as_ptr()) }
        };
        unsafe { RegCloseKey(key) };
        if result == 0 || (!enabled && result == ERROR_FILE_NOT_FOUND) {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error().to_string())
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (enabled, silent);
        Ok(())
    }
}

pub fn is_enabled() -> bool {
    query_command().is_some()
}

pub fn query_command() -> Option<String> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Registry::{
            RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ, REG_SZ,
        };
        let mut key: HKEY = std::ptr::null_mut();
        let status = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                to_wide(RUN_KEY).as_ptr(),
                0,
                KEY_READ,
                &mut key,
            )
        };
        if status != 0 {
            return None;
        }
        let name = to_wide(VALUE_NAME);
        let mut kind = 0u32;
        let mut size = 0u32;
        let query = unsafe {
            RegQueryValueExW(
                key,
                name.as_ptr(),
                std::ptr::null_mut(),
                &mut kind,
                std::ptr::null_mut(),
                &mut size,
            )
        };
        if query != 0 || size == 0 {
            unsafe { RegCloseKey(key) };
            return None;
        }
        let mut buf = vec![0u16; (size as usize / 2).max(1)];
        let query = unsafe {
            RegQueryValueExW(
                key,
                name.as_ptr(),
                std::ptr::null_mut(),
                &mut kind,
                buf.as_mut_ptr() as *mut u8,
                &mut size,
            )
        };
        unsafe { RegCloseKey(key) };
        if query != 0 || kind != REG_SZ {
            return None;
        }
        Some(String::from_utf16_lossy(&buf).trim_end_matches('\0').to_string())
    }
    #[cfg(not(windows))]
    {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_line_quotes_exe() {
        let line = command_line(false).unwrap();
        assert!(line.starts_with('"'));
        assert!(!line.contains("--silent"));
        let silent = command_line(true).unwrap();
        assert!(silent.ends_with(" --silent"));
    }

    #[test]
    fn registry_roundtrip_silent_independent() {
        let previous = query_command();
        set(true, true).expect("enable silent autostart");
        let silent_cmd = query_command().expect("silent command");
        assert!(silent_cmd.contains("--silent"), "{silent_cmd}");
        set(true, false).expect("enable visible autostart");
        let visible_cmd = query_command().expect("visible command");
        assert!(!visible_cmd.contains("--silent"), "{visible_cmd}");
        set(false, false).expect("disable autostart");
        assert!(query_command().is_none());
        if let Some(prev) = previous {
            let _ = set(true, prev.contains("--silent"));
        }
    }
}
