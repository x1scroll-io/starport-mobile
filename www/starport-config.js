/* Starport build-time public configuration (Dec 14 2026).
   WalletConnect project ID from cloud.reown.com. This is a public identifier, not a secret.
   Codemagic writes this file from the STARPORT_WC_PROJECT_ID environment variable
   (see codemagic.yaml). Leave it empty and the WalletConnect button stays hidden;
   users are never asked for a project ID. */
globalThis.__STARPORT_WC_PROJECT_ID__ = globalThis.__STARPORT_WC_PROJECT_ID__ || "";
