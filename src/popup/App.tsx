import { useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { ACTIVE_TASK_STATUSES } from '@/core/models/download-task';
import { PROJECT_LINKS } from '@/shared/constants';
import type { RatingAnswer } from '@/shared/rating/rating-store';
import { Header } from './components/Header';
import { SupportBar } from './components/SupportBar';
import { TabBar, type TabId } from './components/TabBar';
import { playGrab } from './grab';
import { useRating } from './hooks/useRating';
import { useTasks } from './hooks/useTasks';
import { useTheme } from './hooks/useTheme';
import { AboutPage } from './pages/AboutPage';
import { CompletedPage } from './pages/CompletedPage';
import { DetectedPage, NO_REPLY } from './pages/DetectedPage';
import { QueuePage } from './pages/QueuePage';
import { RatePage } from './pages/RatePage';
import { SettingsPage } from './pages/SettingsPage';

export function App() {
  const [chosenTab, setTab] = useState<TabId>('detected');
  const { asking, answer } = useRating();
  /** The rating tab may go while it is open (answered in another window's popup). */
  const tab = chosenTab === 'rate' && !asking ? 'detected' : chosenTab;
  /** About takes the tab bar's place; Back returns to the tab the user was on. */
  const [about, setAbout] = useState(false);
  /** Detected tab's "Show" for ads and previews (1.1.0): kept while the popup is open, across its tabs. */
  const [showHidden, setShowHidden] = useState(false);
  /** Detected tab's "Videos scrolled past" of a feed (1.6.1), kept the same way. */
  const [showOlder, setShowOlder] = useState(false);
  /** Detected tab's answers to Download and the like (1.6.2): one that comes while another tab is open waits here. */
  const [reply, setReply] = useState(NO_REPLY);
  const tasks = useTasks();
  const { theme, setTheme } = useTheme();
  const activeTasks = tasks?.filter((task) => ACTIVE_TASK_STATUSES.includes(task.status)).length ?? 0;
  // Hiệu ứng gắp: từ ô poster lên móng trong header, rồi xuống số đếm của tab Queue.
  // Số đếm Queue được giữ nguyên từ lúc bấm Download tới khi ô bay vào tab Queue, rồi mới nhảy lên.
  const [held, setHeld] = useState<number | null>(null);
  const claw = useRef<SVGSVGElement>(null);
  const tabs = useRef<HTMLDivElement>(null);
  /**
   * Leaving Detected (another tab, About) ends a grab's hold (1.4.0): its tiles are gone, so no
   * animation will release it, and a reply still on its way can no longer reach the page.
   */
  const changeTab = (next: TabId) => {
    if (next !== 'detected') setHeld(null);
    // What was on screen is done with when the user leaves; a later answer is kept until they are back.
    if (tab === 'detected' && next !== 'detected') setReply(NO_REPLY);
    setTab(next);
  };
  /** The keyboard continues from the tab that is open, after a screen with its own buttons went away. */
  const focusTab = () => {
    requestAnimationFrame(() => {
      tabs.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    });
  };
  const answerRating = async (value: RatingAnswer) => {
    // Stored first: the store's page takes the focus, which closes the popup.
    await answer(value);
    // Drawn at once: a frame may come before React's own render, and the focus would go to the tab that leaves.
    flushSync(() => {
      changeTab('detected');
    });
    focusTab();
    if (value === 'rated') void chrome.tabs.create({ url: PROJECT_LINKS.reviews });
  };

  return (
    <div className="flex h-full flex-col">
      <Header clawRef={claw} theme={theme} onThemeChange={setTheme} />
      {about ? (
        <AboutPage
          onBack={() => {
            setAbout(false);
            focusTab();
          }}
        />
      ) : (
        <>
          <TabBar ref={tabs} active={tab} onChange={changeTab} rate={asking} counts={{ queue: held ?? activeTasks }} />
          <main className="min-h-0 flex-1 overflow-y-auto">
            {tab === 'detected' && (
              <DetectedPage
                showHidden={showHidden}
                onShowHiddenChange={setShowHidden}
                showOlder={showOlder}
                onShowOlderChange={setShowOlder}
                reply={reply}
                onReplyChange={setReply}
                onShowQueue={() => {
                  changeTab('queue');
                }}
                onQueueing={() => {
                  setHeld((previous) => previous ?? activeTasks);
                }}
                onQueueAborted={() => {
                  setHeld(null);
                }}
                onQueued={(tiles) => {
                  playGrab(tiles, { claw: claw.current, tabs: tabs.current }, () => {
                    setHeld(null);
                  });
                }}
              />
            )}
            {tab === 'queue' && <QueuePage tasks={tasks} />}
            {tab === 'completed' && <CompletedPage tasks={tasks} />}
            {tab === 'settings' && <SettingsPage />}
            {tab === 'rate' && <RatePage onRate={() => void answerRating('rated')} onDismiss={() => void answerRating('dismissed')} />}
          </main>
          <SupportBar
            onOpenAbout={() => {
              setHeld(null);
              if (tab === 'detected') setReply(NO_REPLY);
              setAbout(true);
            }}
          />
        </>
      )}
    </div>
  );
}
