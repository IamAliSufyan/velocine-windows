//! Profiles: people who share this computer, each with their own Stremio account, library and searches.
//! Downloads and settings are shared. A PIN keeps others out of a profile inside the app; it isn't encryption.

use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::commands::{State, lock, work};
use crate::secret;
use crate::store::Store;

const LIST: &str = "profiles";
const CURRENT: &str = "profile";
/// The profile of everyone who never made another one. Its sign-in has the name it had before there were profiles.
const FIRST: &str = "1";
const MAX_PROFILES: usize = 8;
const MAX_NAME: usize = 24;
const TRIES: u32 = 5;
const WAIT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Profile {
    id: String,
    name: String,
    #[serde(default)]
    pin: bool,
}

#[derive(Serialize)]
pub struct Profiles {
    list: Vec<Profile>,
    current: String,
    /// The current profile has a PIN that wasn't entered yet.
    locked: bool,
}

/// After a few wrong PINs the next try has to wait.
#[derive(Default)]
pub struct Tries {
    wrong: u32,
    until: Option<Instant>,
}

impl Tries {
    fn check(&mut self, right: bool, now: Instant) -> Result<(), String> {
        if let Some(left) = self.until.and_then(|until| until.checked_duration_since(now)).filter(|l| !l.is_zero()) {
            return Err(format!("Too many wrong PINs. Try again in {} seconds.", left.as_secs() + 1));
        }
        self.until = None;
        if right {
            self.wrong = 0;
            return Ok(());
        }
        self.wrong += 1;
        if self.wrong >= TRIES {
            self.wrong = 0;
            self.until = Some(now + WAIT);
        }
        Err("That PIN isn't right.".into())
    }
}

fn account_name(id: &str) -> String {
    if id == FIRST { "stremio".into() } else { format!("stremio-{id}") }
}

fn pin_name(id: &str) -> String {
    format!("pin-{id}")
}

pub fn current(store: &Store) -> String {
    store.get_pref(CURRENT).unwrap_or_else(|| FIRST.into())
}

fn list(store: &Store) -> Vec<Profile> {
    store
        .get_pref(LIST)
        .and_then(|raw| serde_json::from_str::<Vec<Profile>>(&raw).ok())
        .filter(|l| !l.is_empty())
        .unwrap_or_else(|| vec![Profile { id: FIRST.into(), name: "Profile 1".into(), pin: false }])
}

fn save(store: &Store, list: &[Profile]) -> Result<(), String> {
    store.set_pref(LIST, &serde_json::to_string(list).map_err(|e| e.to_string())?)
}

fn clean_name(name: &str) -> Result<String, String> {
    let name: String = name.trim().chars().take(MAX_NAME).collect();
    if name.is_empty() { Err("Give the profile a name.".into()) } else { Ok(name) }
}

/// Puts a new profile at the end of the list and returns its id.
fn add(list: &mut Vec<Profile>, name: &str) -> Result<String, String> {
    if list.len() >= MAX_PROFILES {
        return Err(format!("There can be {MAX_PROFILES} profiles at most."));
    }
    let name = clean_name(name)?;
    let id = (list.iter().filter_map(|p| p.id.parse::<u32>().ok()).max().unwrap_or(0) + 1).to_string();
    list.push(Profile { id: id.clone(), name, pin: false });
    Ok(id)
}

/// Whether the app starts at the PIN.
pub fn starts_locked(store: &Store) -> bool {
    let current = current(store);
    list(store).iter().any(|p| p.id == current && p.pin)
}

pub fn load_key(store: &Store) -> Option<String> {
    secret::load(&account_name(&current(store)))
}

pub fn save_key(store: &Store, key: Option<&str>) -> Result<(), String> {
    let name = account_name(&current(store));
    match key {
        Some(key) => secret::save(&name, key),
        None => secret::forget(&name),
    }
}

fn view(s: &State) -> Profiles {
    Profiles { list: list(&s.store), current: current(&s.store), locked: s.locked() }
}

fn enter(s: &State, id: &str) -> Result<(), String> {
    s.store.set_pref(CURRENT, id)?;
    s.store.set_pref("offline", "no")?;
    s.change_profile(secret::load(&account_name(id)))
}

#[tauri::command]
pub async fn profiles(app: AppHandle) -> Result<Profiles, String> {
    work(app, |_, s| Ok(view(s))).await
}

/// Opens another profile, or the current one when it is locked.
#[tauri::command]
pub async fn profile_open(app: AppHandle, id: String, pin: Option<String>) -> Result<(), String> {
    work(app, move |_, s| {
        let list = list(&s.store);
        let profile = list.iter().find(|p| p.id == id).ok_or("That profile is gone.")?;
        if profile.pin {
            let saved = secret::load(&pin_name(&id));
            lock(&s.pin_tries).check(pin.is_some() && pin == saved, Instant::now())?;
        }
        enter(s, &id)
    })
    .await
}

/// Makes a profile and opens it, signed out.
#[tauri::command]
pub async fn profile_add(app: AppHandle, name: String) -> Result<(), String> {
    work(app, move |_, s| {
        s.unlocked()?;
        let mut list = list(&s.store);
        let id = add(&mut list, &name)?;
        save(&s.store, &list)?;
        enter(s, &id)
    })
    .await
}

#[tauri::command]
pub async fn profile_rename(app: AppHandle, id: String, name: String) -> Result<Profiles, String> {
    work(app, move |_, s| {
        s.unlocked()?;
        let mut list = list(&s.store);
        let name = clean_name(&name)?;
        list.iter_mut().find(|p| p.id == id).ok_or("That profile is gone.")?.name = name;
        save(&s.store, &list)?;
        Ok(view(s))
    })
    .await
}

/// Gives the open profile a PIN, or takes it away.
#[tauri::command]
pub async fn profile_set_pin(app: AppHandle, pin: Option<String>) -> Result<Profiles, String> {
    work(app, move |_, s| {
        s.unlocked()?;
        let id = current(&s.store);
        if let Some(pin) = &pin {
            if pin.len() != 4 || !pin.bytes().all(|b| b.is_ascii_digit()) {
                return Err("A PIN has four digits.".into());
            }
            secret::save(&pin_name(&id), pin)?;
        }
        let mut list = list(&s.store);
        list.iter_mut().find(|p| p.id == id).ok_or("That profile is gone.")?.pin = pin.is_some();
        save(&s.store, &list)?;
        if pin.is_none() {
            secret::forget(&pin_name(&id))?;
        }
        Ok(view(s))
    })
    .await
}

/// Removes a profile from this computer. This needs no PIN: it is the way out when a PIN is forgotten, and
/// nothing is lost, because the library is in the Stremio account. The last profile starts over, signed out.
#[tauri::command]
pub async fn profile_remove(app: AppHandle, id: String) -> Result<Profiles, String> {
    work(app, move |_, s| {
        secret::forget(&account_name(&id))?;
        secret::forget(&pin_name(&id))?;
        s.store.forget_searches(&id)?;
        let mut list = list(&s.store);
        list.retain(|p| p.id != id);
        if list.is_empty() {
            add(&mut list, "Profile 1")?;
        }
        save(&s.store, &list)?;
        if id == current(&s.store) {
            let next = &list[0];
            if next.pin {
                // Still locked, now at the next profile's PIN.
                s.store.set_pref(CURRENT, &next.id)?;
                s.lock_profile()?;
            } else {
                enter(s, &next.id)?;
            }
        }
        Ok(view(s))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn starts_with_one_profile_that_keeps_the_old_sign_in() {
        let store = Store::open_in_memory().expect("open");
        assert_eq!(list(&store).len(), 1);
        assert_eq!(account_name(&current(&store)), "stremio");
        assert!(!starts_locked(&store));
    }

    #[test]
    fn adds_profiles_with_new_ids_and_remembers_a_pin() {
        let store = Store::open_in_memory().expect("open");
        let mut l = list(&store);
        let id = add(&mut l, "  Sam  ").expect("add");
        assert_eq!((id.as_str(), l[1].name.as_str()), ("2", "Sam"));
        assert_eq!(account_name(&id), "stremio-2");
        assert!(add(&mut l, "   ").is_err());
        l[1].pin = true;
        save(&store, &l).expect("save");
        assert!(!starts_locked(&store));
        store.set_pref(CURRENT, "2").expect("pref");
        assert!(starts_locked(&store));
        // A removed profile in the middle doesn't free its number while a later one exists.
        add(&mut l, "Kim").expect("add");
        l.remove(1);
        assert_eq!(add(&mut l, "Lee").expect("add"), "4");
        while l.len() < MAX_PROFILES {
            add(&mut l, "More").expect("add");
        }
        assert!(add(&mut l, "Too many").is_err());
    }

    #[test]
    fn wrong_pins_have_to_wait() {
        let mut tries = Tries::default();
        let now = Instant::now();
        for _ in 0..TRIES {
            assert!(tries.check(false, now).is_err());
        }
        assert!(tries.check(true, now + Duration::from_secs(5)).unwrap_err().contains("seconds"));
        assert!(tries.check(true, now + WAIT).is_ok());
        assert!(tries.check(false, now + WAIT).unwrap_err().contains("isn't right"));
    }
}
