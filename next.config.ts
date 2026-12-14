import type { NextConfig } from "next";

// Chronexa has no public registration or self-service password reset.
// Old starter URLs redirect to sign-in instead of 404ing.
const REMOVED_AUTH_PAGES = [
  "/sign-up",
  "/sign-up-1",
  "/sign-up-2",
  "/forgot-password",
  "/reset-password",
  "/reset-password-1",
  "/reset-password-2",
  "/sign-in-1",
  "/sign-in-2",
];

const nextConfig: NextConfig = {
  output: "standalone",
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
