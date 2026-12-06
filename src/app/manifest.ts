import type { MetadataRoute } from "next";

// Makes Turntide installable ("Add to Home Screen"): opens full-screen like an app.
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Turntide",
    short_name: "Turntide",
    description: "Listen to Spotify in sync with your friends.",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#0b0b0f",
    theme_color: "#0b0b0f",
    icons: [
      { src: "/pwa-icon/192", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/pwa-icon/512", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/pwa-icon/512", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
