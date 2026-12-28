import { Component } from 'react';
import { messageOf } from '@cauldron/shared';

/** Without this, a mistake in the panel would leave an empty page. */
export class ErrorBoundary extends Component<{ children: React.ReactNode }, { error?: unknown }> {
  override state: { error?: unknown } = {};

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  override render() {
    if (!('error' in this.state)) return this.props.children;
    return (
      <section className="section connect" role="alert">
        <h2 className="problem">Panel crashed</h2>
        <p>{messageOf(this.state.error)}</p>
        <p>Containers keep running.</p>
        <button type="button" className="button" onClick={() => location.reload()}>
          Reopen
        </button>
      </section>
    );
  }
}
