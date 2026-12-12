import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { MAX_FOLDER_LENGTH, parseDownloadFolder } from '@/core/download/file-name';
import { ACTIVE_TASKS, SEGMENT_CONCURRENCY } from '@/shared/constants';
import {
  normalizeSubtitleLanguages,
  OUTPUT_FORMATS,
  parseSubtitleLanguages,
  RESOLUTION_PREFERENCES,
  SUBTITLE_FORMATS,
  SUBTITLE_MODES,
  THEMES,
  type OutputFormat,
  type ResolutionPreference,
  type SubtitleFormat,
  type SubtitleMode,
  type Theme,
} from '@/shared/settings/settings';
import { t, type MessageKey } from '@/shared/i18n/i18n';
import { AVAILABLE_LOCALES, LOCALE_NAMES, localeTag } from '@/shared/i18n/locales';
import { isOneOf } from '@/shared/utils/guards';
import { BUTTON } from '../components/buttons';
import { Icon } from '../components/Icon';
import { Segmented } from '../components/Segmented';
import { Select } from '../components/Select';
import { SettingRow } from '../components/SettingRow';
import { Toggle } from '../components/Toggle';
import { useSettings } from '../hooks/useSettings';

const RESOLUTION_LABELS: Record<ResolutionPreference, string> = {
  highest: 'Highest available',
  '2160': '2160p (4K)',
  '1440': '1440p',
  '1080': '1080p',
  '720': '720p',
  '480': '480p',
  '360': '360p',
  lowest: 'Lowest available',
};

const FORMAT_LABELS: Record<OutputFormat, string> = {
  auto: 'Auto',
  mp4: 'MP4',
  mkv: 'MKV',
};

const THEME_LABELS: Record<Theme, MessageKey> = {
  system: 'themeSystem',
  light: 'themeLight',
  dark: 'themeDark',
};

const SUBTITLE_MODE_LABELS: Record<SubtitleMode, string> = {
  file: 'Files',
  embed: 'In video',
  both: 'Both',
};

const SUBTITLE_MODE_OPTIONS = SUBTITLE_MODES.map((value) => ({ value, label: SUBTITLE_MODE_LABELS[value] }));

const SUBTITLE_FORMAT_LABELS: Record<SubtitleFormat, string> = {
  srt: 'SRT',
  vtt: 'WebVTT',
};

const SUBTITLE_FORMAT_OPTIONS = SUBTITLE_FORMATS.map((value) => ({ value, label: SUBTITLE_FORMAT_LABELS[value] }));

/** Thanh trượt vẽ như thanh tiến độ (`.range` trong styles.css): phần đã chọn tới giá trị hiện tại. */
const rangeClass = 'range w-full';

function rangeFill(value: number, { min, max }: { min: number; max: number }): CSSProperties {
  return { '--fill': `${((value - min) / (max - min)) * 100}%` } as CSSProperties;
}

/**
 * A slider setting (1.4.0). While the thumb is dragged it shows the value under it; the value is
 * saved once, when the thumb is let go (or with each arrow key): the worker does not apply every
 * step on the way, and a write still running cannot move the thumb back. A drag shows its value
 * only while the saved value is the one it started from (Reset during a drag wins).
 */
function RangeSetting({
  id,
  label,
  description,
  value,
  limits,
  onCommit,
}: {
  id: string;
  label: (value: number) => string;
  description: string;
  value: number;
  limits: { min: number; max: number };
  onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState<{ from: number; value: number } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const element = input.current;
    if (!element) return;
    // React's onChange follows the thumb ("input"); the native "change" comes when it is let go.
    const commit = () => {
      setDraft(null);
      onCommit(element.valueAsNumber);
    };
    element.addEventListener('change', commit);
    return () => {
      element.removeEventListener('change', commit);
    };
  }, [onCommit]);
  const shown = draft?.from === value ? draft.value : value;
  return (
    <SettingRow
      id={id}
      label={label(shown)}
      description={description}
      stacked
      control={
        <input
          ref={input}
          id={id}
          type="range"
          min={limits.min}
          max={limits.max}
          step={1}
          value={shown}
          style={rangeFill(shown, limits)}
          aria-describedby={`${id}-desc`}
          onChange={(event) => {
            setDraft({ from: value, value: event.currentTarget.valueAsNumber });
          }}
          className={rangeClass}
        />
      }
    />
  );
}

/** Ô nhập 10 px bo góc trên nền `surface`; sai thì viền `danger` (kèm lý do bằng chữ ngay dưới). */
const inputClass =
  'h-[30px] w-full rounded-field bg-surface px-2.5 text-ink placeholder:text-muted aria-invalid:ring-2 aria-invalid:ring-danger';

/**
 * The Downloads subfolder: saved on Enter or when the field loses focus, in
 * the form Chrome accepts (shown back in the field); a path outside
 * Downloads stays in the field with the reason, unsaved.
 */
function DownloadFolderInput({ value, onSave }: { value: string; onSave: (folder: string) => void }) {
  /** What the user is typing; null shows the saved value (also after Reset to defaults). */
  const [draft, setDraft] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const parsed = parseDownloadFolder(draft);
    if (!parsed.ok) {
      setProblem(parsed.reason);
      return;
    }
    setProblem(null);
    setDraft(null);
    if (parsed.folder !== value) onSave(parsed.folder);
  };
  const shown = draft ?? value;
  return (
    <div className="flex flex-col gap-1">
      <input
        id="download-folder"
        type="text"
        value={shown}
        placeholder="Empty: the download folder itself"
        maxLength={MAX_FOLDER_LENGTH * 2}
        spellCheck={false}
        autoComplete="off"
        aria-invalid={problem !== null}
        aria-describedby={problem !== null ? 'download-folder-desc download-folder-error' : 'download-folder-desc'}
        onChange={(event) => {
          setDraft(event.currentTarget.value);
          setProblem(null);
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') commit();
          if (event.key === 'Escape' && draft !== null) {
            event.preventDefault();
            setDraft(null);
            setProblem(null);
          }
        }}
        className={inputClass}
      />
      {problem !== null ? (
        <p id="download-folder-error" role="alert" className="text-meta text-danger">
          {problem}
        </p>
      ) : (
        <p className="truncate text-tech text-muted" title={`Downloads/${value}`}>
          Saving to: Downloads{value === '' ? '' : `/${value}`}
        </p>
      )}
    </div>
  );
}

/** "en, pt-BR" → "English, Brazilian Portuguese" (the tag itself when Chrome has no name for it). */
function languageNames(tags: readonly string[]): string {
  let names: Intl.DisplayNames | undefined;
  try {
    names = new Intl.DisplayNames(['en'], { type: 'language' });
  } catch {
    names = undefined;
  }
  return tags
    .map((tag) => {
      try {
        return names?.of(tag) ?? tag;
      } catch {
        return tag;
      }
    })
    .join(', ');
}

/**
 * Subtitle languages preselected in the Detected tab: saved on Enter or when the field loses
 * focus, in the form Settings keeps ("en, pt-BR"), with their names below. Text with no language
 * code in it stays in the field with the reason, unsaved.
 */
function SubtitleLanguagesInput({ value, onSave }: { value: string; onSave: (languages: string) => void }) {
  /** What the user is typing; null shows the saved value (also after Reset to defaults). */
  const [draft, setDraft] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const languages = normalizeSubtitleLanguages(draft);
    if (languages === '' && draft.trim() !== '') {
      setProblem('No language code found. Use codes such as en, vi or pt-BR.');
      return;
    }
    setProblem(null);
    setDraft(null);
    if (languages !== value) onSave(languages);
  };
  const tags = parseSubtitleLanguages(value);
  return (
    <div className="flex flex-col gap-1">
      <input
        id="subtitle-languages"
        type="text"
        value={draft ?? value}
        placeholder="None: pick subtitles yourself"
        maxLength={200}
        spellCheck={false}
        autoComplete="off"
        aria-invalid={problem !== null}
        aria-describedby={problem !== null ? 'subtitle-languages-desc subtitle-languages-error' : 'subtitle-languages-desc'}
        onChange={(event) => {
          setDraft(event.currentTarget.value);
          setProblem(null);
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') commit();
          if (event.key === 'Escape' && draft !== null) {
            event.preventDefault();
            setDraft(null);
            setProblem(null);
          }
        }}
        className={inputClass}
      />
      {problem !== null ? (
        <p id="subtitle-languages-error" role="alert" className="text-meta text-danger">
          {problem}
        </p>
      ) : (
        <p className="truncate text-tech text-muted" title={tags.length > 0 ? languageNames(tags) : undefined}>
          {tags.length > 0 ? `Preselects: ${languageNames(tags)}` : 'No subtitles preselected'}
        </p>
      )}
    </div>
  );
}

const COLLAPSED_KEY = 'streamgrab.settings.collapsed';

function readCollapsed(): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]');
    return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function writeCollapsed(ids: string[]): void {
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify(ids));
  } catch {
    // Remembering the choice is a convenience only.
  }
}

/**
 * One group of settings: a heading that folds the group, then its rows. One scrolling page, no tabs.
 * Folded content stays in the DOM (`hidden`) so every input keeps its state and id.
 */
function SettingsSection({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  const [open, setOpen] = useState(() => !readCollapsed().includes(id));

  const toggle = () => {
    const next = !open;
    setOpen(next);
    const others = readCollapsed().filter((item) => item !== id);
    writeCollapsed(next ? others : [...others, id]);
  };

  return (
    <section aria-labelledby={id} className="mt-4 border-b border-line pb-1">
      <h2 id={id}>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={`${id}-body`}
          onClick={toggle}
          className="flex w-full cursor-pointer items-center justify-between rounded-field bg-surface px-3 py-2 text-left text-[14px] font-bold text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-strong"
        >
          {title}
          <Icon
            name="chevron"
            className={`size-[14px] shrink-0 text-muted transition-transform duration-150 motion-reduce:transition-none ${open ? '' : '-rotate-90'}`}
          />
        </button>
      </h2>
      <div id={`${id}-body`} hidden={!open} className="divide-y divide-line px-1">
        {children}
      </div>
    </section>
  );
}

export function SettingsPage() {
  const { settings, error, update, reset } = useSettings();

  if (!settings) {
    return <p className="p-4 text-muted">{error ?? 'Loading settings…'}</p>;
  }

  return (
    <div className="px-4 pb-4">
      {error && (
        <p role="alert" className="mt-3 rounded-field bg-danger-surface px-3 py-2 text-meta text-danger">
          {error}
        </p>
      )}

      <SettingsSection id="settings-downloads" title="Downloads">
          <RangeSetting
            id="segment-concurrency"
            label={(value) => `Concurrent segment requests: ${value}`}
            description="Parallel requests per video. More is not always faster; some servers throttle or block aggressive clients."
            value={settings.segmentConcurrency}
            limits={SEGMENT_CONCURRENCY}
            onCommit={(segmentConcurrency) => {
              update({ segmentConcurrency });
            }}
          />

          <RangeSetting
            id="active-tasks"
            label={(value) => `Simultaneous downloads: ${value}`}
            description="Videos that download segments at the same time. Merging always runs one video at a time."
            value={settings.maxActiveTasks}
            limits={ACTIVE_TASKS}
            onCommit={(maxActiveTasks) => {
              update({ maxActiveTasks });
            }}
          />

          <SettingRow
            id="preferred-resolution"
            label="Default resolution"
            description="Picked when a stream offers several qualities. Falls back to the nearest lower one."
            control={
              <Select
                id="preferred-resolution"
                value={settings.preferredResolution}
                aria-describedby="preferred-resolution-desc"
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  if (isOneOf(value, RESOLUTION_PREFERENCES)) update({ preferredResolution: value });
                }}
                className="w-44"
              >
                {RESOLUTION_PREFERENCES.map((option) => (
                  <option key={option} value={option}>
                    {RESOLUTION_LABELS[option]}
                  </option>
                ))}
              </Select>
            }
          />

          <SettingRow
            id="output-format"
            label="Output format"
            description="Streams are copied without re-encoding. Auto saves MP4, or MKV when the streams cannot be stored in MP4."
            control={
              <Select
                id="output-format"
                value={settings.outputFormat}
                aria-describedby="output-format-desc"
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  if (isOneOf(value, OUTPUT_FORMATS)) update({ outputFormat: value });
                }}
                className="w-44"
              >
                {OUTPUT_FORMATS.map((option) => (
                  <option key={option} value={option}>
                    {FORMAT_LABELS[option]}
                  </option>
                ))}
              </Select>
            }
          />

          <SettingRow
            id="download-folder"
            label="Save in a subfolder"
            description="A folder inside Chrome's download folder, such as StreamGrab or Videos/StreamGrab. Chrome creates it when it saves the first video there."
            stacked
            control={
              <DownloadFolderInput
                value={settings.downloadFolder}
                onSave={(folder) => {
                  update({ downloadFolder: folder });
                }}
              />
            }
          />

          <SettingRow
            id="auto-remove"
            label="Remove finished tasks from the queue"
            description="Completed videos stay listed under Completed."
            control={
              <Toggle
                id="auto-remove"
                checked={settings.autoRemoveCompleted}
                labelledBy="auto-remove-label"
                describedBy="auto-remove-desc"
                onChange={(checked) => {
                  update({ autoRemoveCompleted: checked });
                }}
              />
            }
          />
      </SettingsSection>

      <SettingsSection id="settings-subtitles" title="Subtitles">
          <SettingRow
            id="subtitle-languages"
            label="Subtitle languages"
            description="Subtitles in these languages are ticked in the Detected tab, one per language, in this order. Language codes such as en, vi or pt-BR."
            stacked
            control={
              <SubtitleLanguagesInput
                value={settings.subtitleLanguages}
                onSave={(subtitleLanguages) => {
                  update({ subtitleLanguages });
                }}
              />
            }
          />

          <SettingRow
            id="subtitle-mode"
            label="Where subtitles go"
            description="In video puts them inside the MP4/MKV (HLS and DASH; direct video files get files)."
            group
            control={
              <Segmented
                id="subtitle-mode"
                name="subtitle-mode"
                value={settings.subtitleMode}
                options={SUBTITLE_MODE_OPTIONS}
                labelledBy="subtitle-mode-label"
                describedBy="subtitle-mode-desc"
                onChange={(subtitleMode) => {
                  update({ subtitleMode });
                }}
                className="w-48"
              />
            }
          />

          <SettingRow
            id="subtitle-format"
            label="Subtitle files"
            description="SRT plays in most players. WebVTT keeps the format the site serves."
            group
            control={
              <Segmented
                id="subtitle-format"
                name="subtitle-format"
                value={settings.subtitleFormat}
                options={SUBTITLE_FORMAT_OPTIONS}
                labelledBy="subtitle-format-label"
                describedBy="subtitle-format-desc"
                onChange={(subtitleFormat) => {
                  update({ subtitleFormat });
                }}
                className="w-48"
              />
            }
          />
      </SettingsSection>

      <SettingsSection id="settings-detection" title="Detection">
          <SettingRow
            id="auto-detect"
            label="Detect videos automatically"
            description="Watch page network traffic for supported media streams."
            control={
              <Toggle
                id="auto-detect"
                checked={settings.autoDetect}
                labelledBy="auto-detect-label"
                describedBy="auto-detect-desc"
                onChange={(checked) => {
                  update({ autoDetect: checked });
                }}
              />
            }
          />

          <SettingRow
            id="hide-junk"
            label="Hide ads and previews"
            description="Leave out video ads, thumbnails and hover previews. The Detected tab can still show them."
            control={
              <Toggle
                id="hide-junk"
                checked={settings.hideJunk}
                labelledBy="hide-junk-label"
                describedBy="hide-junk-desc"
                onChange={(checked) => {
                  update({ hideJunk: checked });
                }}
              />
            }
          />
      </SettingsSection>

      <SettingsSection id="settings-appearance" title={t('settingsAppearance')}>
          <SettingRow
            id="theme"
            label={t('settingsTheme')}
            description={t('settingsThemeDesc')}
            group
            control={
              <Segmented
                id="theme"
                name="theme"
                value={settings.theme}
                options={THEMES.map((value) => ({ value, label: t(THEME_LABELS[value]) }))}
                labelledBy="theme-label"
                describedBy="theme-desc"
                onChange={(theme) => {
                  update({ theme });
                }}
                className="w-48"
              />
            }
          />

          <SettingRow
            id="language"
            label={t('settingsLanguage')}
            description={t('settingsLanguageDesc')}
            control={
              <Select
                id="language"
                value={settings.language}
                aria-describedby="language-desc"
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  if (value === 'auto' || isOneOf(value, AVAILABLE_LOCALES)) update({ language: value });
                }}
                className="w-48"
              >
                <option value="auto">{t('languageFollowChrome')}</option>
                {AVAILABLE_LOCALES.map((code) => (
                  <option key={code} value={code} lang={localeTag(code)}>
                    {LOCALE_NAMES[code]}
                  </option>
                ))}
              </Select>
            }
          />
      </SettingsSection>

      <button type="button" onClick={reset} className={`${BUTTON.ghost} mt-1 -ml-2.5`}>
        Reset to defaults
      </button>
    </div>
  );
}
