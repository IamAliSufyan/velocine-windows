import { Check, Minus, Plus, X } from 'lucide-preact';
import type { ComponentChildren, RefObject } from 'preact';
import type { AddonSubtitle, AudioDevice, CastDevice, PlayerStats, Track } from './api';
import {
  buildStatsRows,
  formatAudioTrack,
  formatDelay,
  formatSpeed,
  formatSubtitleTrack,
  groupAddonSubtitles,
  type PlayerSettings,
  SPEEDS,
} from './playerHelpers';

export interface PanelTab {
  id: string;
  label: string;
  active: boolean;
  onSelect: () => void;
}

export function PlayerPanel(props: {
  title: string;
  side?: boolean;
  tabs?: readonly PanelTab[];
  animate: boolean;
  panelRef: RefObject<HTMLDivElement>;
  onClose: () => void;
  children: ComponentChildren;
}) {
  return (
    <div
      ref={props.panelRef}
      class={`player-panel ${props.side ? 'side' : ''} ${props.animate ? 'animate' : ''}`}
      role="dialog"
      aria-label={props.title}
    >
      <div class="panel-head">
        {props.tabs ? (
          <div class="panel-tabs" role="tablist" aria-label="Audio and subtitles">
            {props.tabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={tab.active}
                class={`panel-tab ${tab.active ? 'active' : ''}`}
                onClick={tab.onSelect}
              >
                {tab.label}
              </button>
            ))}
          </div>
        ) : (
          <h3>{props.title}</h3>
        )}
        <button type="button" class="panel-close" aria-label={`Close ${props.title}`} onClick={props.onClose}>
          <X size={16} />
        </button>
      </div>
      <div class="panel-body">{props.children}</div>
    </div>
  );
}

function ToggleRow(props: { label: string; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      class="panel-switch-row"
      aria-checked={props.checked}
      onClick={() => props.onChange(!props.checked)}
    >
      <span>{props.label}</span>
      <span class={`switch-track ${props.checked ? 'on' : ''}`} aria-hidden="true">
        <span class="switch-knob" />
      </span>
    </button>
  );
}

function DelayRow(props: { label: string; value: number; step: number; onChange: (ms: number) => void }) {
  return (
    <div class="panel-control">
      <div class="panel-control-head">
        <span class="panel-control-label">{props.label}</span>
        <button
          type="button"
          class="panel-reset"
          disabled={props.value === 0}
          onClick={() => props.onChange(0)}
        >
          Reset
        </button>
      </div>
      <div class="delay-stepper">
        <button
          type="button"
          class="step-btn"
          aria-label={`Decrease ${props.label.toLowerCase()} by ${props.step} ms`}
          onClick={() => props.onChange(props.value - props.step)}
        >
          <Minus size={14} />
        </button>
        <span class="delay-value">{formatDelay(props.value)}</span>
        <button
          type="button"
          class="step-btn"
          aria-label={`Increase ${props.label.toLowerCase()} by ${props.step} ms`}
          onClick={() => props.onChange(props.value + props.step)}
        >
          <Plus size={14} />
        </button>
      </div>
    </div>
  );
}

function RangeRow(props: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  display: string;
  onChange: (value: number) => void;
}) {
  const pct = ((props.value - props.min) / (props.max - props.min)) * 100;
  return (
    <div class="panel-control">
      <div class="panel-control-head">
        <span class="panel-control-label">{props.label}</span>
        <span class="panel-control-value">{props.display}</span>
      </div>
      <div class="panel-range">
        <div class="panel-range-rail" aria-hidden="true">
          <div class="panel-range-fill" style={{ width: `${pct}%` }} />
          <div class="panel-range-thumb" style={{ left: `${pct}%` }} />
        </div>
        <input
          type="range"
          min={props.min}
          max={props.max}
          step={props.step}
          value={props.value}
          aria-label={props.label}
          aria-valuetext={props.display}
          onInput={(e) => props.onChange(+e.currentTarget.value)}
        />
      </div>
    </div>
  );
}

function matchesAddon(track: Track, sub: AddonSubtitle): boolean {
  return track.external && (track.title === sub.fileName || track.filename === sub.fileName);
}

export function SubtitlesPanel(props: {
  tracks: Track[];
  addonSubs: AddonSubtitle[] | null;
  addonLoading: boolean;
  activeAddonPrimary: number | null;
  activeAddonSecondary: number | null;
  settings: PlayerSettings;
  onSelectPrimary: (id: number | null) => void;
  onSelectSecondary: (id: number | null) => void;
  onPickAddon: (sub: AddonSubtitle, second: boolean) => void;
  onToggleSecond: (on: boolean) => void;
  onDelay: (ms: number) => void;
  onSize: (pct: number) => void;
  onHeight: (height: number) => void;
  onBox: (on: boolean) => void;
}) {
  const addonList = props.addonSubs ?? [];
  // Keep in-file tracks plus any local external tracks not already shown in the addon list.
  const fileTracks = props.tracks.filter(
    (t) => !t.external || !addonList.some((sub) => matchesAddon(t, sub)),
  );
  const primaryTrack = props.tracks.find((t) => t.selected && !t.secondary) ?? null;
  const secondaryTrack = props.tracks.find((t) => t.secondary) ?? null;
  const hasPrimary = primaryTrack !== null || props.activeAddonPrimary !== null;
  const addonGroups = groupAddonSubtitles(addonList);

  if (fileTracks.length === 0 && !props.addonLoading && addonList.length === 0) {
    return <p class="panel-empty">No subtitles available.</p>;
  }

  const isAddonActive = (sub: AddonSubtitle, second: boolean) => {
    const activeIdx = second ? props.activeAddonSecondary : props.activeAddonPrimary;
    const track = second ? secondaryTrack : primaryTrack;
    return activeIdx === sub.index || (track !== null && matchesAddon(track, sub));
  };

  return (
    <>
      <div class="panel-section">
        <button
          type="button"
          class={`panel-option ${!hasPrimary ? 'active' : ''}`}
          aria-pressed={!hasPrimary}
          onClick={() => props.onSelectPrimary(null)}
        >
          <span class="option-main">Off</span>
          {!hasPrimary && <Check size={16} class="option-check" />}
        </button>

        {fileTracks.map((track) => {
          const { primary, meta } = formatSubtitleTrack(track);
          const active = primaryTrack?.id === track.id;
          return (
            <button
              key={track.id}
              type="button"
              class={`panel-option ${active ? 'active' : ''}`}
              aria-pressed={active}
              onClick={() => props.onSelectPrimary(track.id)}
            >
              <span class="option-text">
                <span class="option-main">{primary}</span>
                {meta.length > 0 && <span class="option-meta">{meta.join(' · ')}</span>}
              </span>
              {active && <Check size={16} class="option-check" />}
            </button>
          );
        })}
      </div>

      {(props.addonLoading || addonGroups.length > 0) && (
        <div class="panel-section">
          <div class="panel-section-title">Online subtitles</div>
          {props.addonLoading && <p class="panel-note">Loading subtitles…</p>}
          {addonGroups.map((group) => (
            <div key={group.lang} class="sub-group">
              <div class="sub-lang">{group.lang}</div>
              {group.items.map((sub) => {
                const active = isAddonActive(sub, false);
                return (
                  <button
                    key={sub.index}
                    type="button"
                    class={`panel-option ${active ? 'active' : ''}`}
                    aria-pressed={active}
                    title={sub.fileName}
                    onClick={() => props.onPickAddon(sub, false)}
                  >
                    <span class="option-text">
                      <span class="sub-filename">{sub.fileName}</span>
                    </span>
                    {active && <Check size={16} class="option-check" />}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}

      {hasPrimary && (
        <div class="panel-section panel-divider">
          <ToggleRow label="Second subtitle" checked={props.settings.secondSubOn} onChange={props.onToggleSecond} />
          {props.settings.secondSubOn && (
            <div class="second-sub-list">
              <button
                type="button"
                class={`panel-option ${!secondaryTrack && props.activeAddonSecondary === null ? 'active' : ''}`}
                aria-pressed={!secondaryTrack && props.activeAddonSecondary === null}
                onClick={() => props.onSelectSecondary(null)}
              >
                <span class="option-main">Off</span>
                {!secondaryTrack && props.activeAddonSecondary === null && <Check size={16} class="option-check" />}
              </button>
              {fileTracks
                .filter((t) => t.id !== primaryTrack?.id)
                .map((track) => {
                  const { primary, meta } = formatSubtitleTrack(track);
                  const active = secondaryTrack?.id === track.id;
                  return (
                    <button
                      key={`sec-${track.id}`}
                      type="button"
                      class={`panel-option ${active ? 'active' : ''}`}
                      aria-pressed={active}
                      onClick={() => props.onSelectSecondary(track.id)}
                    >
                      <span class="option-text">
                        <span class="option-main">{primary}</span>
                        {meta.length > 0 && <span class="option-meta">{meta.join(' · ')}</span>}
                      </span>
                      {active && <Check size={16} class="option-check" />}
                    </button>
                  );
                })}
              {addonGroups.map((group) => (
                <div key={`sec-${group.lang}`} class="sub-group">
                  <div class="sub-lang">{group.lang}</div>
                  {group.items.map((sub) => {
                    const active = isAddonActive(sub, true);
                    return (
                      <button
                        key={`sec-addon-${sub.index}`}
                        type="button"
                        class={`panel-option ${active ? 'active' : ''}`}
                        aria-pressed={active}
                        title={sub.fileName}
                        onClick={() => props.onPickAddon(sub, true)}
                      >
                        <span class="option-text">
                          <span class="sub-filename">{sub.fileName}</span>
                        </span>
                        {active && <Check size={16} class="option-check" />}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div class="panel-section panel-divider">
        <DelayRow label="Delay" value={props.settings.subtitleDelay} step={250} onChange={props.onDelay} />
        <RangeRow
          label="Size"
          value={props.settings.subtitleSize}
          min={50}
          max={200}
          step={10}
          display={`${props.settings.subtitleSize}%`}
          onChange={props.onSize}
        />
        <RangeRow
          label="Position"
          value={props.settings.subtitleHeight}
          min={0}
          max={100}
          step={5}
          display={`${props.settings.subtitleHeight}%`}
          onChange={props.onHeight}
        />
        <ToggleRow label="Background box" checked={props.settings.subtitleBox} onChange={props.onBox} />
      </div>
    </>
  );
}

export function AudioPanel(props: {
  tracks: Track[];
  devices: AudioDevice[] | null;
  devicesLoading: boolean;
  settings: PlayerSettings;
  onSelectTrack: (id: number) => void;
  onDelay: (ms: number) => void;
  onNightMode: (on: boolean) => void;
  onDialogueBoost: (on: boolean) => void;
  onSelectDevice: (name: string | null) => void;
}) {
  const customDevices = (props.devices ?? []).filter((d) => d.name !== 'auto');

  return (
    <>
      <div class="panel-section">
        <div class="panel-section-title">Track</div>
        {props.tracks.length === 0 ? (
          <p class="panel-empty">No audio tracks.</p>
        ) : (
          props.tracks.map((track) => {
            const { primary, meta } = formatAudioTrack(track);
            return (
              <button
                key={track.id}
                type="button"
                class={`panel-option ${track.selected ? 'active' : ''}`}
                aria-pressed={track.selected}
                onClick={() => props.onSelectTrack(track.id)}
              >
                <span class="option-text">
                  <span class="option-main">{primary}</span>
                  {meta.length > 0 && <span class="option-meta">{meta.join(' · ')}</span>}
                </span>
                {track.selected && <Check size={16} class="option-check" />}
              </button>
            );
          })
        )}
      </div>

      <div class="panel-section panel-divider">
        <DelayRow label="Delay" value={props.settings.audioDelay} step={50} onChange={props.onDelay} />
        <ToggleRow label="Night mode" checked={props.settings.nightMode} onChange={props.onNightMode} />
        <ToggleRow label="Dialogue boost" checked={props.settings.dialogueBoost} onChange={props.onDialogueBoost} />
      </div>

      <div class="panel-section panel-divider">
        <div class="panel-section-title">Output device</div>
        {props.devicesLoading && !props.devices ? (
          <p class="panel-note">Loading devices…</p>
        ) : (
          <>
            <button
              type="button"
              class={`panel-option ${props.settings.audioDevice === null ? 'active' : ''}`}
              aria-pressed={props.settings.audioDevice === null}
              onClick={() => props.onSelectDevice(null)}
            >
              <span class="option-main">Default</span>
              {props.settings.audioDevice === null && <Check size={16} class="option-check" />}
            </button>
            {customDevices.map((dev) => {
              const active = props.settings.audioDevice === dev.name;
              return (
                <button
                  key={dev.name}
                  type="button"
                  class={`panel-option ${active ? 'active' : ''}`}
                  aria-pressed={active}
                  title={dev.description}
                  onClick={() => props.onSelectDevice(dev.name)}
                >
                  <span class="option-text">
                    <span class="option-main">{dev.description}</span>
                  </span>
                  {active && <Check size={16} class="option-check" />}
                </button>
              );
            })}
          </>
        )}
      </div>
    </>
  );
}

export function SpeedPanel(props: { speed: number; onSpeed: (speed: number) => void }) {
  return (
    <div class="speed-panel">
      <output class="speed-value">{formatSpeed(props.speed)}</output>
      <RangeRow
        label="Speed"
        value={props.speed}
        min={SPEEDS[0]}
        max={SPEEDS[SPEEDS.length - 1]}
        step={0.05}
        display={formatSpeed(props.speed)}
        onChange={props.onSpeed}
      />
      <div class="speed-ends" aria-hidden="true">
        <span>{formatSpeed(SPEEDS[0])}</span>
        <span>{formatSpeed(SPEEDS[SPEEDS.length - 1])}</span>
      </div>
    </div>
  );
}

export function CastPanel(props: {
  devices: CastDevice[] | null;
  error: string;
  active: string | null;
  onPick: (id: string | null) => void;
}) {
  if (props.error) return <p class="panel-empty">{props.error}</p>;
  if (!props.devices) return <p class="panel-empty">Looking for TVs…</p>;
  if (!props.devices.length) {
    return <p class="panel-empty">No TV found. It has to be on, and on the same network as this computer.</p>;
  }
  return (
    <div class="panel-section">
      {[{ id: null, name: 'This computer' }, ...props.devices].map((device) => {
        const active = props.active === device.id;
        return (
          <button
            key={device.id ?? ''}
            type="button"
            class={`panel-option ${active ? 'active' : ''}`}
            aria-pressed={active}
            onClick={() => props.onPick(device.id)}
          >
            <span class="option-main">{device.name}</span>
            {active && <Check size={16} class="option-check" />}
          </button>
        );
      })}
    </div>
  );
}

export function StatsCard(props: { stats: PlayerStats | null; onClose: () => void }) {
  const rows = buildStatsRows(props.stats);
  return (
    <aside class="stats-card" aria-label="Playback stats">
      <div class="stats-head">
        <span>Stats</span>
        <button type="button" class="panel-close" aria-label="Close stats" onClick={props.onClose}>
          <X size={14} />
        </button>
      </div>
      {rows.length === 0 ? (
        <p class="panel-note">Waiting for video…</p>
      ) : (
        <dl class="stats-list">
          {rows.map((row) => (
            <div key={row.label} class="stats-row">
              <dt>{row.label}</dt>
              <dd>{row.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </aside>
  );
}
