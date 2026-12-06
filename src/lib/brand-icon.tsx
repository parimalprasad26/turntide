// The app mark: a green "vinyl record" on the dark background. Rendered to PNG
// with next/og for the PWA manifest and the iOS home-screen icon.
export function BrandMark({ size }: { size: number }) {
  const record = Math.round(size * 0.62);
  const label = Math.round(size * 0.22);
  const hole = Math.round(size * 0.05);
  return (
    <div style={{ width: size, height: size, display: "flex", alignItems: "center", justifyContent: "center", background: "#0b0b0f" }}>
      <div
        style={{
          width: record,
          height: record,
          borderRadius: "50%",
          background: "#1ed760",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <div
          style={{
            width: label,
            height: label,
            borderRadius: "50%",
            background: "#0b0b0f",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <div style={{ width: hole, height: hole, borderRadius: "50%", background: "#1ed760" }} />
        </div>
      </div>
    </div>
  );
}
