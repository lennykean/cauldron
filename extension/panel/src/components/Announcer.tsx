import { createContext, useCallback, useContext, useState } from 'react';

const Announce = createContext<(text: string) => void>(() => {});

/** Tells a screen reader about something that happened, without moving the focus. */
export const useAnnounce = () => useContext(Announce);

export function Announcer({ children }: { children: React.ReactNode }) {
  const [message, setMessage] = useState({ id: 0, text: '' });
  const announce = useCallback((text: string) => setMessage(({ id }) => ({ id: id + 1, text })), []);
  return (
    <Announce value={announce}>
      {children}
      <div role="status" className="hidden">
        {/* A new element each time, so that the same text is read again. */}
        <span key={message.id}>{message.text}</span>
      </div>
    </Announce>
  );
}
