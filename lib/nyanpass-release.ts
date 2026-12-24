export type TrustedNyanpassRelease = {
  installerUrl: string;
  installerSha256: string;
  binaryBaseUrl: string;
  binaryRelease: string;
  binaryAmd64Sha256: string;
  binaryAmd64v3Sha256: string;
  binaryArm64Sha256: string;
};

export const DEFAULT_NYANPASS_RELEASE: TrustedNyanpassRelease = {
  installerUrl: 'https://dl.nyafw.com/download/nyanpass-install.sh',
  installerSha256: '1e1bf1708bd1f1b1d46e778a3f88d8858202fac9103c2af05961f6b478e1aef2',
  binaryBaseUrl: 'https://dl.nyafw.com/download/zf-nc20261217',
  binaryRelease: '28a531cb-09de-48f4-bd3e-a973daa23559',
  binaryAmd64Sha256: '48aad7dcc420614e611c7e60e46b813f956242c971bec7444b40b6e9af15b841',
  binaryAmd64v3Sha256: 'e75bf0ab886872cb9bd5d1db76b872f7e23264582db2e4383f1f67471e960563',
  binaryArm64Sha256: '588692357053a753bb4b9ba00ac1ba4bcfacee2d5cdcb656fc1e9babf93f912e',
};

export async function trustedNyanpassRelease(): Promise<TrustedNyanpassRelease> {
  const environment = process.env;
  const manifest = {
    installerUrl: environment.PULSEDNS_NYANPASS_INSTALLER_URL?.trim() || DEFAULT_NYANPASS_RELEASE.installerUrl,
    installerSha256: environment.PULSEDNS_NYANPASS_INSTALLER_SHA256?.trim() || DEFAULT_NYANPASS_RELEASE.installerSha256,
    binaryBaseUrl: environment.PULSEDNS_NYANPASS_BINARY_BASE_URL?.trim() || DEFAULT_NYANPASS_RELEASE.binaryBaseUrl,
    binaryRelease: environment.PULSEDNS_NYANPASS_BINARY_RELEASE?.trim() || DEFAULT_NYANPASS_RELEASE.binaryRelease,
    binaryAmd64Sha256: environment.PULSEDNS_NYANPASS_BINARY_AMD64_SHA256?.trim() || DEFAULT_NYANPASS_RELEASE.binaryAmd64Sha256,
    binaryAmd64v3Sha256: environment.PULSEDNS_NYANPASS_BINARY_AMD64V3_SHA256?.trim() || DEFAULT_NYANPASS_RELEASE.binaryAmd64v3Sha256,
    binaryArm64Sha256: environment.PULSEDNS_NYANPASS_BINARY_ARM64_SHA256?.trim() || DEFAULT_NYANPASS_RELEASE.binaryArm64Sha256,
  };
  validateTrustedNyanpassRelease(manifest);
  return manifest;
}

export function validateTrustedNyanpassRelease(manifest: TrustedNyanpassRelease) {
  validateOfficialUrl(manifest.installerUrl, '/download/nyanpass-install.sh', true);
  validateOfficialUrl(manifest.binaryBaseUrl, '/download/', false);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(manifest.binaryRelease)) {
    throw new Error('PULSEDNS_NYANPASS_BINARY_RELEASE must be a lowercase UUIDv4');
  }
  for (const [name, hash] of Object.entries({
    PULSEDNS_NYANPASS_INSTALLER_SHA256: manifest.installerSha256,
    PULSEDNS_NYANPASS_BINARY_AMD64_SHA256: manifest.binaryAmd64Sha256,
    PULSEDNS_NYANPASS_BINARY_AMD64V3_SHA256: manifest.binaryAmd64v3Sha256,
    PULSEDNS_NYANPASS_BINARY_ARM64_SHA256: manifest.binaryArm64Sha256,
  })) {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error(`${name} must be a lowercase SHA-256 digest`);
  }
}

function validateOfficialUrl(value: string, pathname: string, exactPath: boolean) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Nyanpass release URLs must be valid HTTPS URLs');
  }
  const pathMatches = exactPath ? url.pathname === pathname : url.pathname.startsWith(pathname) && url.pathname.length > pathname.length;
  if (url.protocol !== 'https:' || url.hostname !== 'dl.nyafw.com' || url.port || url.username || url.password || url.search || url.hash || !pathMatches) {
    throw new Error('Nyanpass release URLs must use the trusted dl.nyafw.com download path');
  }
}
