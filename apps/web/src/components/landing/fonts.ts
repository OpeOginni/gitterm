import { IBM_Plex_Mono, Inter } from "next/font/google";

// The OpenCode desktop and phone mocks use OpenCode's own type: Inter and IBM Plex Mono.
const inter = Inter({ subsets: ["latin"], variable: "--font-inter", display: "swap" });
const plex = IBM_Plex_Mono({
  subsets: ["latin"],
  weight: ["400", "500"],
  variable: "--font-plex",
  display: "swap",
});

/** Class names that define the mocks' font variables; put them on the landing root. */
export const mockFonts = `${inter.variable} ${plex.variable}`;
