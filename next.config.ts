import type { NextConfig } from "next";

// Chronexa has no public registration. Old starter URLs redirect to sign-in
// instead of 404ing. /forgot-password and /reset-password are real pages
// (Better Auth password reset).
const REMOVED_AUTH_PAGES = [
  "/sign-up",
  "/sign-up-1",
  "/sign-up-2",
  "/reset-password-1",
  "/reset-password-2",
  "/sign-in-1",
  "/sign-in-2",
];

// Pages and endpoints that handle single-use tokens: never cached, never
// indexed, and no Referer leaves them.
const TOKEN_HEADERS = [
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "Cache-Control", value: "no-store" },
  { key: "X-Robots-Tag", value: "noindex, nofollow" },
];

// The whole client portal is private to one person, so it gets the same
// headers. It also may not be framed: one click there signs a person in.
const PORTAL_HEADERS = [
  ...TOKEN_HEADERS,
  { key: "X-Content-Type-Options", value: "nosniff" },
  {
    key: "Content-Security-Policy",
    value:
      "frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'",
  },
];

const nextConfig: NextConfig = {
  output: "standalone",
  async headers() {
    return [
      { source: "/portal/:path*", headers: PORTAL_HEADERS },
      ...[
        "/invite",
        "/reset-password",
        "/forgot-password",
        "/api/invitations/:path*",
      ].map((source) => ({ source, headers: TOKEN_HEADERS })),
    ];
  },
  async redirects() {
    return [
      ...REMOVED_AUTH_PAGES.map((source) => ({
        source,
        destination: "/sign-in",
        permanent: false,
      })),
      // The starter's mock users page is replaced by employee access management.
      { source: "/users", destination: "/admin/employees", permanent: false },
    ];
  },
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "lh3.googleusercontent.com",
      },
      {
        protocol: "https",
        hostname: "avatars.githubusercontent.com",
      },
      {
        protocol: "https",
        hostname: "github.com",
      },
    ],
  },
};

export default nextConfig;
