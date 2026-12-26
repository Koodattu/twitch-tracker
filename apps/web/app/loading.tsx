export default function Loading() {
  return (
    <div className="loading-layout" aria-busy="true" aria-live="polite">
      <span className="sr-only">Loading analytics</span>
      <span className="skeleton-line skeleton-title" aria-hidden="true" />
      <section className="skeleton-panel" aria-hidden="true">
        {Array.from({ length: 10 }, (_, index) => <span className="skeleton-line skeleton-panel-row" key={index} />)}
      </section>
    </div>
  );
}
