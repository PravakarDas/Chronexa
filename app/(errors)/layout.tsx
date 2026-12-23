import { AuthProvider } from "@/contexts/auth-context";

export default function ErrorsLayout({ children }: { children: React.ReactNode }) {
  return <AuthProvider>{children}</AuthProvider>;
}
