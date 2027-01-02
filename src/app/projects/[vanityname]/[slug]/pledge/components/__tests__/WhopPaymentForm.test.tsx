import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, act, fireEvent } from "@testing-library/react";

/**
 * Wiring test for the Whop card form.
 *
 * It runs the real `@whop/elements` loader and the real
 * `@whop/elements-react` components. Only Whop's hosted script (which the
 * loader would fetch from cdn.whop.com) is replaced by a stand-in that
 * records what our page asks it to do. So this proves what we hand to
 * Whop and what we do when it reports back; it does not prove Whop accepts
 * a given checkout.
 */

vi.mock("@/components/providers/auth-provider", () => ({
  useSession: () => ({ data: { user: { email: "backer@example.com" } }, status: "authenticated" }),
}));
vi.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: "light" }) }));

const apiFetch = vi.fn();
vi.mock("@/lib/fetch-utils", () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));

type Options = Record<string, unknown>;
interface Recorded {
  globalConfig: Options | null;
  checkoutOptions: Options | null;
  elementName: string | null;
  elementOptions: Options | null;
  mounted: boolean;
}
const recorded: Recorded = {
  globalConfig: null,
  checkoutOptions: null,
  elementName: null,
  elementOptions: null,
  mounted: false,
};

// The shape `@whop/elements-react` drives: a namespace handle that reports
// its loading state, and element handles that own a container node.
function installFakeWhop() {
  (window as unknown as { WhopElements: unknown }).WhopElements = (config: Options) => {
    recorded.globalConfig = config;
    return {
      checkout: {
        create(options: Options) {
          recorded.checkoutOptions = options;
          return {
            create(name: string, elementOptions: Options) {
              recorded.elementName = name;
              recorded.elementOptions = elementOptions;
              recorded.mounted = true;
              return {
                container: document.createElement("div"),
                destroy() {},
                update() {},
              };
            },
            update() {},
            destroy() {},
            isLoading: () => false,
            subscribeLoading: () => () => {},
          };
        },
      },
    };
  };
}

async function renderForm(extra: Record<string, unknown> = {}) {
  const { WhopPaymentForm } = await import("../WhopPaymentForm");
  const props = {
    sessionId: "ch_test123",
    pledgeId: "pledge1",
    environment: "production" as const,
    agreedToTerms: true,
    isProcessing: false,
    setIsProcessing: vi.fn(),
    onSuccess: vi.fn(),
    onError: vi.fn(),
    total: 40,
    ...extra,
  };
  render(<WhopPaymentForm {...props} />);
  return props;
}

describe("WhopPaymentForm", () => {
  beforeEach(() => {
    vi.resetModules();
    apiFetch.mockReset();
    recorded.globalConfig = null;
    recorded.checkoutOptions = null;
    recorded.elementName = null;
    recorded.elementOptions = null;
    recorded.mounted = false;
    document.head.querySelectorAll("script[data-whop-elements]").forEach((s) => s.remove());
    installFakeWhop();
    window.history.replaceState({}, "", "/projects/divinity/closure-1/pledge");
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as { WhopElements?: unknown }).WhopElements;
  });

  it("does not open a checkout until the terms are agreed", async () => {
    await renderForm({ agreedToTerms: false });
    expect(screen.getByText(/agree to the terms/i)).toBeTruthy();
    expect(recorded.checkoutOptions).toBeNull();
  });

  it("opens the server-created checkout inside the page, with a return address on this site", async () => {
    await renderForm();
    await waitFor(() => expect(recorded.mounted).toBe(true));

    // The checkout configuration our server made, and nothing about price.
    expect(recorded.checkoutOptions?.checkoutConfiguration).toBe("ch_test123");
    expect(recorded.checkoutOptions?.plan).toBeUndefined();
    expect(recorded.checkoutOptions?.items).toBeUndefined();
    expect(recorded.elementName).toBe("checkout");
    expect(recorded.elementOptions?.buyerEmail).toBe("backer@example.com");

    // No advertising pixel, production environment.
    expect(recorded.globalConfig?.skipPixel).toBe(true);
    expect(recorded.globalConfig?.environment).toBe("production");

    const returnUrl = new URL(String(recorded.checkoutOptions?.returnUrl));
    expect(returnUrl.origin).toBe(window.location.origin);
    expect(returnUrl.pathname).toBe("/checkout/whop/return");
    expect(returnUrl.searchParams.get("c")).toBe("/api/whop/confirm/pledge1");
    expect(returnUrl.searchParams.get("next")).toBe("/projects/divinity/closure-1/pledge");
  });

  it("confirms with our server when Whop reports a payment, then reports success", async () => {
    apiFetch.mockResolvedValue({ ok: true, json: async () => ({ success: true }) });
    const props = await renderForm();
    await waitFor(() => expect(recorded.mounted).toBe(true));

    const onComplete = recorded.checkoutOptions?.onComplete as (p: unknown) => void;
    await act(async () => {
      onComplete({ sessionId: "chs_1", result: "payment", paymentId: "pay_1" });
    });

    await waitFor(() => expect(props.onSuccess).toHaveBeenCalledTimes(1));
    expect(apiFetch).toHaveBeenCalledTimes(1);
    const [url, init] = apiFetch.mock.calls[0] as [string, { method: string; body: string }];
    expect(url).toBe("/api/whop/confirm/pledge1");
    expect(init.method).toBe("POST");
    // The payment id is never sent: the server reads the payment from Whop.
    expect(JSON.parse(init.body)).toEqual({});
  });

  it("sends the setup id when the checkout only saved a card", async () => {
    apiFetch.mockResolvedValue({ ok: true, json: async () => ({ success: true }) });
    const props = await renderForm({ saveCard: true, confirmUrl: "/api/pledges/pledge1/whop-card" });
    await waitFor(() => expect(recorded.mounted).toBe(true));
    expect(screen.getByText(/You are not charged today/i)).toBeTruthy();

    const onComplete = recorded.checkoutOptions?.onComplete as (p: unknown) => void;
    await act(async () => {
      onComplete({ sessionId: "chs_1", result: "setup", setupIntentId: "sint_9" });
    });

    await waitFor(() => expect(props.onSuccess).toHaveBeenCalledTimes(1));
    const [url, init] = apiFetch.mock.calls[0] as [string, { body: string }];
    expect(url).toBe("/api/pledges/pledge1/whop-card");
    expect(JSON.parse(init.body)).toEqual({ setupIntentId: "sint_9" });
  });

  it("keeps asking our server while Whop has not reported the payment yet", async () => {
    apiFetch
      .mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: "not yet" }) })
      .mockResolvedValue({ ok: true, status: 200, json: async () => ({ success: true }) });
    const props = await renderForm();
    await waitFor(() => expect(recorded.mounted).toBe(true));

    const onComplete = recorded.checkoutOptions?.onComplete as (p: unknown) => void;
    await act(async () => {
      onComplete({ sessionId: "chs_1", result: "payment", paymentId: "pay_1" });
    });

    await waitFor(() => expect(props.onSuccess).toHaveBeenCalledTimes(1), { timeout: 6000 });
    expect(apiFetch).toHaveBeenCalledTimes(2);
    expect(props.onError).not.toHaveBeenCalled();
  }, 10000);

  it("never tells a backer who has paid to pay again, and never reports success, when the confirm is refused", async () => {
    apiFetch.mockResolvedValue({ ok: false, status: 401, json: async () => ({ error: "Unauthorized" }) });
    const props = await renderForm();
    await waitFor(() => expect(recorded.mounted).toBe(true));

    const onComplete = recorded.checkoutOptions?.onComplete as (p: unknown) => void;
    await act(async () => {
      onComplete({ sessionId: "chs_1", result: "payment", paymentId: "pay_1" });
    });

    await waitFor(() => expect(props.onError).toHaveBeenCalledWith(expect.stringContaining("Do not pay again")));
    expect(props.onSuccess).not.toHaveBeenCalled();
    // A refusal that asking again will not change is not retried.
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it("replaces the card form with a do-not-pay-again notice, and confirms from its Check again button", async () => {
    apiFetch.mockResolvedValue({ ok: false, status: 401, json: async () => ({ error: "Unauthorized" }) });
    const props = await renderForm();
    await waitFor(() => expect(recorded.mounted).toBe(true));

    const onComplete = recorded.checkoutOptions?.onComplete as (p: unknown) => void;
    await act(async () => {
      onComplete({ sessionId: "chs_1", result: "payment", paymentId: "pay_1" });
    });

    const notice = await screen.findByText(/Do not pay again/i);
    expect(notice).toBeTruthy();
    expect(screen.queryByText(/Secure checkout powered by Whop/i)).toBeNull();

    apiFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ success: true }) });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Check again/i }));
    });
    await waitFor(() => expect(props.onSuccess).toHaveBeenCalledTimes(1));
  });

  it("shows a retry, not a dead form, when Whop refuses to open the checkout", async () => {
    const reports: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: { body?: string }) => {
        if (init?.body) reports.push(init.body);
        return { ok: true, json: async () => ({}) };
      })
    );
    await renderForm();
    await waitFor(() => expect(recorded.mounted).toBe(true));

    const onError = recorded.elementOptions?.onError as (e: { message: string; code?: string }) => void;
    await act(async () => {
      onError({ message: "This checkout is no longer available", code: "checkout_unavailable" });
    });

    expect(await screen.findByText(/could not open this checkout/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /try again/i })).toBeTruthy();
    // Whop's own words reach our error log, so we hear about it.
    expect(reports.some((b) => b.includes("This checkout is no longer available"))).toBe(true);
    vi.unstubAllGlobals();
  });
});
