use std::io;

#[cfg(windows)]
use std::{ffi::c_void, ptr, slice};

#[cfg(windows)]
use windows_sys::Win32::Foundation::LocalFree;
#[cfg(windows)]
use windows_sys::Win32::Security::Cryptography::{
    CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
};

#[cfg(windows)]
struct LocalAllocation(*mut c_void);

#[cfg(windows)]
impl Drop for LocalAllocation {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: this guard owns a buffer allocated by DPAPI for LocalFree.
            unsafe {
                LocalFree(self.0);
            }
        }
    }
}

#[cfg(windows)]
fn input_blob(data: &[u8]) -> io::Result<CRYPT_INTEGER_BLOB> {
    let cb_data = u32::try_from(data.len()).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "DPAPI input exceeds the Win32 buffer limit",
        )
    })?;

    // DPAPI reads these input bytes; DATA_BLOB uses a mutable pointer in its ABI.
    Ok(CRYPT_INTEGER_BLOB {
        cbData: cb_data,
        pbData: data.as_ptr() as *mut u8,
    })
}

#[cfg(windows)]
fn copy_output(blob: &CRYPT_INTEGER_BLOB) -> io::Result<Vec<u8>> {
    let len = blob.cbData as usize;
    if len == 0 {
        return Ok(Vec::new());
    }
    if blob.pbData.is_null() || len > isize::MAX as usize {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "DPAPI returned an invalid output buffer",
        ));
    }

    // SAFETY: DPAPI initialized cbData bytes, and the caller keeps the allocation alive.
    Ok(unsafe { slice::from_raw_parts(blob.pbData, len) }.to_vec())
}

#[cfg(windows)]
pub fn protect(data: &[u8], entropy: &[u8]) -> io::Result<Vec<u8>> {
    let input = input_blob(data)?;
    let entropy = input_blob(entropy)?;
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: ptr::null_mut(),
    };

    // SAFETY: all input buffers live through the call; output is writable.
    // Omitting CRYPTPROTECT_LOCAL_MACHINE binds protection to the current user.
    let succeeded = unsafe {
        CryptProtectData(
            &input,
            ptr::null(),
            &entropy,
            ptr::null(),
            ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    let _output_allocation = LocalAllocation(output.pbData.cast());

    if succeeded == 0 {
        return Err(io::Error::last_os_error());
    }

    copy_output(&output)
}

#[cfg(windows)]
pub fn unprotect(data: &[u8], entropy: &[u8]) -> io::Result<Vec<u8>> {
    let input = input_blob(data)?;
    let entropy = input_blob(entropy)?;
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: ptr::null_mut(),
    };

    // SAFETY: all input buffers live through the call; output is writable.
    let succeeded = unsafe {
        CryptUnprotectData(
            &input,
            ptr::null_mut(),
            &entropy,
            ptr::null(),
            ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    let _output_allocation = LocalAllocation(output.pbData.cast());

    if succeeded == 0 {
        return Err(io::Error::last_os_error());
    }

    copy_output(&output)
}

#[cfg(not(windows))]
pub fn protect(_data: &[u8], _entropy: &[u8]) -> io::Result<Vec<u8>> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "DPAPI is only available on Windows",
    ))
}

#[cfg(not(windows))]
pub fn unprotect(_data: &[u8], _entropy: &[u8]) -> io::Result<Vec<u8>> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "DPAPI is only available on Windows",
    ))
}

#[cfg(test)]
mod tests {
    #[cfg(not(windows))]
    #[test]
    fn unsupported_platform_never_silently_copies_secrets() {
        assert_eq!(
            super::protect(b"secret", b"purpose").unwrap_err().kind(),
            std::io::ErrorKind::Unsupported
        );
        assert_eq!(
            super::unprotect(b"secret", b"purpose").unwrap_err().kind(),
            std::io::ErrorKind::Unsupported
        );
    }

    #[cfg(windows)]
    #[test]
    fn raw_current_user_dpapi_roundtrips_and_binds_entropy() {
        let protected = super::protect(
            b"test bytes \0 \xF0\x9F\x98\x80",
            b"clipboard-manager/desktop-link/v1",
        )
        .unwrap();
        assert_eq!(
            super::unprotect(&protected, b"clipboard-manager/desktop-link/v1").unwrap(),
            b"test bytes \0 \xF0\x9F\x98\x80"
        );
        assert!(super::unprotect(&protected, b"other-purpose").is_err());
    }
}
