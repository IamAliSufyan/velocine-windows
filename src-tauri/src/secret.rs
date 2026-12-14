//! Each profile's Stremio sign-in key and PIN, kept in Windows Credential Manager. A key goes only to Stremio:
//! neither ever goes to the page, the cache or a log.

#[cfg(windows)]
mod place {
    fn entry(name: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new("Velocine", name).map_err(|_| "Windows Credential Manager isn't available".into())
    }

    pub fn load(name: &str) -> Option<String> {
        entry(name).ok()?.get_password().ok()
    }

    pub fn save(name: &str, secret: &str) -> Result<(), String> {
        entry(name)?.set_password(secret).map_err(|_| "This couldn't be saved on this computer".into())
    }

    pub fn forget(name: &str) -> Result<(), String> {
        match entry(name)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err("This couldn't be removed from this computer".into()),
        }
    }
}

/// On other systems (development only) the sign-in lasts until the app closes.
#[cfg(not(windows))]
mod place {
    pub fn load(_: &str) -> Option<String> {
        None
    }
    pub fn save(_: &str, _: &str) -> Result<(), String> {
        Ok(())
    }
    pub fn forget(_: &str) -> Result<(), String> {
        Ok(())
    }
}

pub use place::{forget, load, save};
