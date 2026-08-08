"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  createWalletClient,
  custom,
  getAddress,
  type Address,
  type EIP1193Provider,
} from "viem";
import { isPremiumBypassEnabled } from "@/lib/premium";
import { ensureTargetChain } from "@/lib/wallet/chain";

export interface WalletInfo {
  uuid: string;
  name: string;
  icon: string;
  rdns: string;
}

interface EIP6963ProviderDetail {
  info: WalletInfo;
  provider: EIP1193Provider;
}

interface EIP6963AnnounceEvent extends Event {
  detail: EIP6963ProviderDetail;
}

export interface WalletContextValue {
  address: string | null;
  /** Alias of address (0x) for portfolio UI compatibility */
  ethAddress: string | null;
  /** Raw EIP-1193 provider of the connected wallet (for swap tx/signing). */
  walletProvider: EIP1193Provider | null;
  isConnected: boolean;
  isConnecting: boolean;
  wallets: WalletInfo[];
  discoveredWallets: WalletInfo[];
  connectedWallet: WalletInfo | null;
  connect: (walletUuid?: string) => Promise<void>;
  disconnect: () => void;
  isPremium: boolean;
  premiumLoading: boolean;
  recheckPremium: () => void;
  signMessage: (message: string) => Promise<string | null>;
}

const STORAGE_KEY = "nest_wallet";
const SIGN_MESSAGE =
  "Sign this message to verify your wallet for Nest.\n\nThis does not cost any gas or approve any transactions.";

interface StoredSession {
  address: string;
  uuid: string;
}

function loadSession(): StoredSession | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as StoredSession;
  } catch {
    return null;
  }
}

function saveSession(data: StoredSession): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
}

function clearSession(): void {
  localStorage.removeItem(STORAGE_KEY);
}

function isUserRejection(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: number; message?: string };
  if (e.code === 4001) return true;
  return typeof e.message === "string" && /user rejected|denied/i.test(e.message);
}

const WalletContext = createContext<WalletContextValue | null>(null);

export function WalletProvider({ children }: { children: ReactNode }) {
  const [address, setAddress] = useState<string | null>(null);
  const [isConnecting, setIsConnecting] = useState(false);
  const [wallets, setWallets] = useState<EIP6963ProviderDetail[]>([]);
  const [connectedUuid, setConnectedUuid] = useState<string | null>(null);
  const [isPremium, setIsPremium] = useState(() => isPremiumBypassEnabled());
  const [premiumLoading, setPremiumLoading] = useState(false);
  const [activeProvider, setActiveProvider] = useState<EIP1193Provider | null>(null);

  useEffect(() => {
    const onAnnounce = (event: Event) => {
      const { detail } = event as EIP6963AnnounceEvent;
      setWallets((prev) => {
        if (prev.some((w) => w.info.uuid === detail.info.uuid)) return prev;
        return [...prev, detail];
      });
    };
    window.addEventListener("eip6963:announceProvider", onAnnounce);
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    return () => window.removeEventListener("eip6963:announceProvider", onAnnounce);
  }, []);

  const checkPremium = useCallback((addr: string) => {
    if (isPremiumBypassEnabled()) {
      setIsPremium(true);
      setPremiumLoading(false);
      return;
    }
    setPremiumLoading(true);
    fetch(`/api/premium-check?address=${encodeURIComponent(addr)}`)
      .then(async (r) => {
        // A failed request is NOT an answer. Parsing a 429 body yielded
        // `isPremium: undefined` -> false, so a rate limit silently revoked a
        // paying user's premium for the rest of the session. Same for a network
        // blip via .catch. Leave the previous verdict standing instead; the
        // server re-checks premium on every gated call, so holding the old
        // value cannot grant access the backend would refuse.
        if (!r.ok) throw new Error(`premium-check ${r.status}`);
        const data = await r.json();
        setIsPremium(Boolean(data?.isPremium));
      })
      .catch(() => {
        /* keep whatever we last knew */
      })
      .finally(() => setPremiumLoading(false));
  }, []);

  const disconnect = useCallback(() => {
    clearSession();
    setAddress(null);
    setConnectedUuid(null);
    setActiveProvider(null);
    setIsPremium(isPremiumBypassEnabled());
  }, []);

  useEffect(() => {
    if (wallets.length === 0) return;
    const session = loadSession();
    if (!session) return;
    const detail = wallets.find((w) => w.info.uuid === session.uuid);
    if (!detail) return;

    let cancelled = false;
    void (async () => {
      try {
        const banRes = await fetch(
          `/api/moderation/status?address=${encodeURIComponent(session.address)}`,
        );
        const banData = (await banRes.json()) as { banned?: boolean };
        if (cancelled) return;
        if (banData.banned || banRes.status === 403) {
          disconnect();
          return;
        }
        setActiveProvider(detail.provider);
        setConnectedUuid(detail.info.uuid);
        setAddress(session.address);
        checkPremium(session.address);
        void ensureTargetChain(detail.provider).catch(() => {
          /* optional on restore — connect flow will re-prompt */
        });
      } catch {
        if (cancelled) return;
        // If status check fails, allow restore (fail-open for availability).
        setActiveProvider(detail.provider);
        setConnectedUuid(detail.info.uuid);
        setAddress(session.address);
        checkPremium(session.address);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [wallets, checkPremium, disconnect]);

  // Keep session in sync with wallet account / chain changes
  useEffect(() => {
    if (!activeProvider) return;

    const onAccountsChanged = (accounts: unknown) => {
      const list = Array.isArray(accounts) ? (accounts as string[]) : [];
      if (!list[0]) {
        disconnect();
        return;
      }
      const next = getAddress(list[0] as Address);
      void fetch(`/api/moderation/status?address=${encodeURIComponent(next)}`)
        .then(async (banRes) => {
          const banData = (await banRes.json()) as { banned?: boolean };
          if (banData.banned || banRes.status === 403) {
            disconnect();
            return;
          }
          setAddress(next);
          if (connectedUuid) saveSession({ address: next, uuid: connectedUuid });
          checkPremium(next);
        })
        .catch(() => {
          setAddress(next);
          if (connectedUuid) saveSession({ address: next, uuid: connectedUuid });
          checkPremium(next);
        });
    };

    const onChainChanged = () => {
      // Providers typically reload or re-emit; re-prompt to target chain quietly.
      void ensureTargetChain(activeProvider).catch(() => {
        /* user may dismiss; leave connected */
      });
    };

    const provider = activeProvider as EIP1193Provider & {
      on?: (event: string, handler: (...args: unknown[]) => void) => void;
      removeListener?: (event: string, handler: (...args: unknown[]) => void) => void;
    };

    provider.on?.("accountsChanged", onAccountsChanged);
    provider.on?.("chainChanged", onChainChanged);
    return () => {
      provider.removeListener?.("accountsChanged", onAccountsChanged);
      provider.removeListener?.("chainChanged", onChainChanged);
    };
  }, [activeProvider, connectedUuid, checkPremium, disconnect]);

  const connect = useCallback(
    async (walletUuid?: string) => {
      setIsConnecting(true);
      try {
        const detail =
          (walletUuid
            ? wallets.find((w) => w.info.uuid === walletUuid)
            : wallets[0]) ?? null;
        if (!detail) throw new Error("No wallet available. Install a browser wallet.");

        const accounts = (await detail.provider.request({
          method: "eth_requestAccounts",
        })) as string[];
        if (!accounts?.[0]) throw new Error("No accounts returned");

        // Best-effort at connect time: a user who declines the switch stays
        // connected and can browse. Anything that signs value-bearing calldata
        // calls ensureTargetChain again and fails closed there instead.
        await ensureTargetChain(detail.provider).catch(() => undefined);

        const ethAddr = getAddress(accounts[0] as Address);

        const banRes = await fetch(
          `/api/moderation/status?address=${encodeURIComponent(ethAddr)}`,
        );
        const banData = (await banRes.json()) as { banned?: boolean; error?: string };
        if (banData.banned || banRes.status === 403) {
          throw new Error("This wallet is banned from Nest");
        }

        const client = createWalletClient({
          transport: custom(detail.provider),
        });

        await client.signMessage({
          account: ethAddr,
          message: SIGN_MESSAGE,
        });

        setActiveProvider(detail.provider);
        setConnectedUuid(detail.info.uuid);
        setAddress(ethAddr);
        saveSession({ address: ethAddr, uuid: detail.info.uuid });
        checkPremium(ethAddr);
      } catch (err) {
        if (isUserRejection(err)) {
          throw new Error("user rejected the request");
        }
        throw err;
      } finally {
        setIsConnecting(false);
      }
    },
    [wallets, checkPremium]
  );

  const signMessage = useCallback(
    async (message: string): Promise<string | null> => {
      if (!activeProvider || !address) return null;
      const client = createWalletClient({ transport: custom(activeProvider) });
      return client.signMessage({
        account: address as Address,
        message,
      });
    },
    [activeProvider, address]
  );

  const recheckPremium = useCallback(() => {
    if (address) checkPremium(address);
  }, [address, checkPremium]);

  const walletInfos = useMemo(() => wallets.map((w) => w.info), [wallets]);
  const connectedWallet = useMemo(
    () => walletInfos.find((w) => w.uuid === connectedUuid) ?? null,
    [walletInfos, connectedUuid]
  );

  const value = useMemo<WalletContextValue>(
    () => ({
      address,
      ethAddress: address,
      walletProvider: activeProvider,
      isConnected: Boolean(address),
      isConnecting,
      wallets: walletInfos,
      discoveredWallets: walletInfos,
      connectedWallet,
      connect,
      disconnect,
      isPremium,
      premiumLoading,
      recheckPremium,
      signMessage,
    }),
    [
      address,
      activeProvider,
      isConnecting,
      walletInfos,
      connectedWallet,
      connect,
      disconnect,
      isPremium,
      premiumLoading,
      recheckPremium,
      signMessage,
    ]
  );

  return <WalletContext.Provider value={value}>{children}</WalletContext.Provider>;
}

export function useWallet(): WalletContextValue {
  const ctx = useContext(WalletContext);
  if (!ctx) throw new Error("useWallet must be used within a <WalletProvider>");
  return ctx;
}
