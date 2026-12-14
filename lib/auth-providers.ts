// Server-only helper: which optional OAuth providers are configured.
// A provider is enabled only when both its client ID and secret are set to
// non-placeholder values. Email/password sign-in is always available.
// Providers never create new users (disableSignUp): they can only sign in
// accounts that already exist. `disableImplicitSignUp` is not used because a
// client can bypass it by sending `requestSignUp: true`.

export type SocialProviderId = "google" | "github";

function isConfigured(value: string | undefined): value is string {
  return !!value && value.trim() !== "" && !value.startsWith("your-");
}

export function getSocialProviderConfig() {
  const config: {
    google?: {
      clientId: string;
      clientSecret: string;
      prompt: "select_account";
      disableSignUp: true;
    };
    github?: { clientId: string; clientSecret: string; disableSignUp: true };
  } = {};

  const {
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET,
    GITHUB_CLIENT_ID,
    GITHUB_CLIENT_SECRET,
  } = process.env;

  if (isConfigured(GOOGLE_CLIENT_ID) && isConfigured(GOOGLE_CLIENT_SECRET)) {
    config.google = {
      clientId: GOOGLE_CLIENT_ID,
      clientSecret: GOOGLE_CLIENT_SECRET,
      prompt: "select_account",
      disableSignUp: true,
    };
  }
  if (isConfigured(GITHUB_CLIENT_ID) && isConfigured(GITHUB_CLIENT_SECRET)) {
    config.github = {
      clientId: GITHUB_CLIENT_ID,
      clientSecret: GITHUB_CLIENT_SECRET,
      disableSignUp: true,
    };
  }

  return config;
}

export function getEnabledSocialProviders(): SocialProviderId[] {
  return Object.keys(getSocialProviderConfig()) as SocialProviderId[];
}
