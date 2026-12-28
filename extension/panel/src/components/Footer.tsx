export function Footer() {
  return (
    <footer>
      {/* The place for the switch. It gets its function together with cauldron-bridge. */}
      <div className="bridge">
        <div>
          <span id="bridge">cauldron-bridge</span>
          <p id="bridge-text">Not available</p>
        </div>
        <button type="button" role="switch" className="switch" aria-checked="false" aria-labelledby="bridge" aria-describedby="bridge-text" disabled />
      </div>
    </footer>
  );
}
