//! The Stremio sign-in key, kept in Windows Credential Manager. It goes only to Stremio: never to the page,
//! the cache or a log.

#[cfg(windows)]
mod place {
    fn entry() -> Result<keyring::Entry, String> {
        keyring::Entry::new("Velocine", "stremio").map_err(|_| "Windows Credential Manager isn't available".into())
    }

    pub fn load() -> Option<String> {
        entry().ok()?.get_password().ok()
    }

    pub fn save(key: &str) -> Result<(), String> {
        entry()?.set_password(key).map_err(|_| "The sign-in couldn't be saved on this computer".into())
    }

    pub fn forget() -> Result<(), String> {
        match entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err("The sign-in couldn't be removed from this computer".into()),
        }
    }
}

/// On other systems (development only) the sign-in lasts until the app closes.
#[cfg(not(windows))]
mod place {
    pub fn load() -> Option<String> {
        None
    }
    pub fn save(_: &str) -> Result<(), String> {
        Ok(())
    }
    pub fn forget() -> Result<(), String> {
        Ok(())
    }
}

pub use place::{forget, load, save};
