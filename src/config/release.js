// The Android app offered on /download. Update this for each new APK:
//
//   1. Build it: Planner_Flow → npm run build:release (→ dist/planner-flow-<version>-<code>.apk)
//   2. Checksum and size (PowerShell): Get-FileHash <apk> -Algorithm SHA256 ; (Get-Item <apk>).Length
//   3. GitHub → Planner_Flow_Backend → Releases → Draft a new release, tag `v<version>-<code>`,
//      attach the APK (keep its file name), publish.
//   4. Change the values below and deploy.
//
// The APK (≈100 MB) is too big for the repo or a Vercel deployment, so it
// lives on the GitHub release; APK_DOWNLOAD_URL can point somewhere else.

const REPO = "https://github.com/faizan619/Planner_Flow_Backend";

const version = "1.3.0";
const versionCode = 16;
const fileName = `planner-flow-${version}-${versionCode}.apk`;

export const release = {
  version,
  versionCode,
  fileName,
  releasedOn: "2026-12-24",
  sizeBytes: 111_365_926,
  // SHA-256 of the APK file, so people can check the download is intact.
  sha256: "6f53ca3719c24bff33b8c39b579d9beec8b6c141669ea0193d54be5931ee350b",
  // SHA-256 of the signing certificate. The same for every version: Android
  // only installs an update signed with the same key.
  certificateSha256: "2d719fb45b33367015d3a1dfa2f0739b23992cd6d331a21eb989d48bead07a0a",
  minAndroid: "Android 7.0 or newer",
  // The app (1.0.6 and later) asks people to update when a newer versionCode
  // is out. Versions below this one must update: no "Later".
  //   minor update (optional): leave this as it is
  //   major update (required): set it to the new versionCode
  // Never lower it (exception: 1.0.7 was withdrawn on 2026-10-30, back to 1.0.6, optional).
  minimumVersionCode: 14, // 1.3.0: a minor update, optional (1.1.0 was the last required one)
  downloadUrl: process.env.APK_DOWNLOAD_URL || `${REPO}/releases/download/v${version}-${versionCode}/${fileName}`,
  releasePage: `${REPO}/releases/tag/v${version}-${versionCode}`,
  whatsNew: [
    "New Diary tab: a ten-second daily check-in — tap how your day felt, and add a tension, a win and a gratitude if you like. Turn it on in Settings → Sections you use",
    "Diary reflections: your month’s moods as a line, your streak, and gentle patterns — tap any day to see what you wrote",
    "An optional evening diary reminder at 9, 10 or 11 PM, with one-tap mood buttons right in the notification",
    "Keep your planner on this phone only, with your own save and restore backup files",
    "Dashboard: habits done per week is now a clearer trend line, with easier-to-read week labels",
    "Fixes and polish across the app",
  ],
};
