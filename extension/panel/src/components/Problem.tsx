import { Icon } from './Icon.tsx';

/** In place of the containers: why there are none to see, and what helps. */
export function Problem({ title, text, isError, children }: { title: string; text: string; isError: boolean; children?: React.ReactNode }) {
  return (
    <section className="section connect">
      <div role={isError ? 'alert' : undefined}>
        <h2 className="problem">
          {isError && <Icon name="error" className="error" />}
          {title}
        </h2>
        <p>{text}</p>
      </div>
      {children}
    </section>
  );
}
