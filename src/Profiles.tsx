import { useEffect, useRef, useState } from 'preact/hooks';
import * as api from './api';
import { ConfirmDialog, Menu, type MenuAnchor } from './Menu';
import { THEMES } from './shell';
import { toast } from './Toast';

const PIN_LENGTH = 4;
const digits = (text: string) => text.replace(/\D/g, '').slice(0, PIN_LENGTH);

function Avatar({ profile }: { profile: api.Profile }) {
  return (
    <i class="avatar" aria-hidden="true" style={{ background: THEMES[(Number(profile.id) - 1) % THEMES.length].accent }}>
      {[...profile.name][0].toUpperCase()}
    </i>
  );
}

/** Who is watching, in the top bar. Only there when there is someone to switch to. */
export function ProfileButton(props: { profiles: api.Profiles; onOpen: (p: api.Profile) => void; onManage: () => void }) {
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  const { list, current } = props.profiles;
  const me = list.find((p) => p.id === current) ?? list[0];
  return (
    <>
      <button
        class="icon-button"
        title={me.name}
        aria-label={`Profile: ${me.name}`}
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        onClick={(e) => setAnchor(anchor ? null : { kind: 'element', el: e.currentTarget, align: 'right' })}
      >
        <Avatar profile={me} />
      </button>
      <Menu
        anchor={anchor}
        label="Profiles"
        onClose={() => setAnchor(null)}
        items={[
          ...list.map((p) => ({ id: p.id, label: p.name, checked: p.id === current, onSelect: () => void (p.id !== current && props.onOpen(p)) })),
          { id: 'manage', label: 'Manage profiles', separator: true, onSelect: props.onManage },
        ]}
      />
    </>
  );
}

/** Asks who is watching and for the PIN: the whole window at start, a dialog when switching. */
export function ProfileGate(props: { profiles: api.Profiles; chosen: string; onOpened: () => Promise<void>; onCancel?: () => void }) {
  const [list, setList] = useState(props.profiles.list);
  const [id, setId] = useState(props.chosen);
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [forgot, setForgot] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const profile = list.find((p) => p.id === id) ?? list[0];
  useEffect(() => input.current?.focus(), []);

  async function enter(who: api.Profile, code: string | null) {
    setBusy(true);
    setError('');
    try {
      await api.profileOpen(who.id, code);
      await props.onOpened();
    } catch (e) {
      setError(String(e));
      setPin('');
      setBusy(false);
      requestAnimationFrame(() => input.current?.focus());
    }
  }

  async function remove() {
    setForgot(false);
    try {
      const left = await api.profileRemove(profile.id);
      // Someone else's profile has a PIN of its own.
      if (left.locked) {
        setList(left.list);
        setId(left.current);
        setPin('');
        setError('');
      } else await props.onOpened();
    } catch (e) {
      setError(String(e));
    }
  }

  return (
    <div class={`profile-gate ${props.onCancel ? 'confirm-dialog' : ''}`} role={props.onCancel ? 'dialog' : undefined} aria-label="Enter the PIN">
      <h1>{props.onCancel ? `PIN for ${profile.name}` : "Who's watching?"}</h1>
      {!props.onCancel && (
        <div class="profile-tiles">
          {list.map((p) => (
            <button
              key={p.id}
              disabled={busy}
              aria-current={p.id === profile.id ? 'true' : undefined}
              onClick={() => {
                setId(p.id);
                setPin('');
                setError('');
                if (p.pin) input.current?.focus();
                else void enter(p, null);
              }}
            >
              <Avatar profile={p} />
              <span>{p.name}</span>
            </button>
          ))}
        </div>
      )}
      <input
        ref={input}
        class="pin"
        type="password"
        inputMode="numeric"
        autoComplete="off"
        placeholder="PIN"
        aria-label={`PIN for ${profile.name}`}
        value={pin}
        readOnly={busy}
        onInput={(e) => {
          const code = digits(e.currentTarget.value);
          e.currentTarget.value = code;
          setPin(code);
          if (code.length === PIN_LENGTH) void enter(profile, code);
        }}
      />
      <p class="error" role="alert">{error}</p>
      <div class="gate-actions">
        <button class="text-button" onClick={() => setForgot(true)}>Forgot the PIN?</button>
        {props.onCancel && <button class="text-button" onClick={props.onCancel}>Cancel</button>}
      </div>
      <ConfirmDialog
        open={forgot}
        title={`Remove ${profile.name} from this computer?`}
        message="A forgotten PIN can't be read back. Remove the profile, add it again and sign in: the library and progress are in the Stremio account and come back."
        confirmLabel="Remove profile"
        danger
        onConfirm={() => void remove()}
        onCancel={() => setForgot(false)}
      />
    </div>
  );
}

/** The Profiles part of Settings. */
export function ProfileSettings(props: {
  profiles: api.Profiles;
  onChange: (profiles: api.Profiles) => void;
  onOpen: (profile: api.Profile) => void;
  onReopen: () => Promise<void>;
}) {
  const { list, current } = props.profiles;
  const [name, setName] = useState('');
  const [pin, setPin] = useState<string | null>(null);
  const [removing, setRemoving] = useState<api.Profile | null>(null);
  const newPin = useRef<HTMLInputElement>(null);
  const askingPin = pin !== null;
  useEffect(() => newPin.current?.focus(), [askingPin]);
  const fail = (e: unknown) => toast(String(e));

  const savePin = (code: string | null) =>
    void api.profileSetPin(code).then((now) => {
      setPin(null);
      props.onChange(now);
      toast(code ? 'PIN set. This profile asks for it from now on.' : 'PIN removed');
    }, fail);

  return (
    <section>
      <h2>Profiles</h2>
      <div class="card">
        {list.map((p) => (
          <div class="row" key={p.id}>
            <div class="profile-name">
              <Avatar profile={p} />
              <div>
                <input
                  class="edit-row-name"
                  aria-label={`Name of ${p.name}`}
                  maxLength={24}
                  defaultValue={p.name}
                  onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
                  onBlur={(e) => {
                    const to = e.currentTarget.value.trim();
                    if (to && to !== p.name) void api.profileRename(p.id, to).then(props.onChange, fail);
                    else e.currentTarget.value = p.name;
                  }}
                />
                <p class="note">{[p.id === current && 'Open now', p.pin && 'Has a PIN'].filter(Boolean).join(' · ')}</p>
              </div>
            </div>
            {p.id === current ? (
              pin === null ? (
                <>
                  {p.pin && <button class="button" onClick={() => savePin(null)}>Remove PIN</button>}
                  <button class="button" onClick={() => setPin('')}>{p.pin ? 'Change PIN' : 'Set a PIN'}</button>
                </>
              ) : (
                <>
                  <input
                    class="pin small"
                    inputMode="numeric"
                    ref={newPin}
                    aria-label="New PIN, four digits"
                    placeholder="0000"
                    value={pin}
                    onKeyDown={(e) => e.key === 'Escape' && setPin(null)}
                    onInput={(e) => {
                      const code = digits(e.currentTarget.value);
                      e.currentTarget.value = code;
                      setPin(code);
                      if (code.length === PIN_LENGTH) savePin(code);
                    }}
                  />
                  <button class="button" onClick={() => setPin(null)}>Cancel</button>
                </>
              )
            ) : (
              <button class="button" onClick={() => props.onOpen(p)}>Open</button>
            )}
            {list.length > 1 && <button class="button danger-btn" onClick={() => setRemoving(p)}>Remove</button>}
          </div>
        ))}
        <form
          class="row"
          onSubmit={(e) => {
            e.preventDefault();
            void api.profileAdd(name).then(props.onReopen).catch(fail);
          }}
        >
          <div>
            <strong>Add a profile</strong>
            <p class="note">For someone else with their own Stremio account. Downloads and settings are shared.</p>
          </div>
          <label class="field"><input aria-label="Name of the new profile" placeholder="Name" maxLength={24} required value={name} onInput={(e) => setName(e.currentTarget.value)} /></label>
          <button class="button" disabled={!name.trim()}>Add</button>
        </form>
      </div>
      <ConfirmDialog
        open={!!removing}
        title={`Remove ${removing?.name} from this computer?`}
        message="It is signed out here. The library and progress stay in the Stremio account."
        confirmLabel="Remove profile"
        danger
        onConfirm={() => {
          const id = removing!.id;
          setRemoving(null);
          void api.profileRemove(id).then((now) => (id === current ? props.onReopen() : props.onChange(now))).catch(fail);
        }}
        onCancel={() => setRemoving(null)}
      />
    </section>
  );
}
