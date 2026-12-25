"use client";

import { useEffect, useState } from "react";
import { trackCheckoutContact } from "@/lib/track";
import Script from "next/script";
import { useRouter } from "next/navigation";
import { useStore } from "@/components/StoreProvider";
import { createClient } from "@/utils/supabase/client";
import { COD_ADVANCE_AMOUNT } from "@/lib/legal-info";

declare global {
  interface Window {
    Razorpay: any;
  }
}

type Quote = {
  subtotal: number;
  discount: number;
  delivery: number;
  total: number;
};

export default function CheckoutPage() {
  const { cart, clearCart } = useStore();
  const router = useRouter();
  const supabase = createClient();

  const [name, setName] = useState("");
  const [mobile, setMobile] = useState("");
  const [email, setEmail] = useState("");
  const [address, setAddress] = useState("");
  const [pinCode, setPinCode] = useState("");
  const [city, setCity] = useState("");
  const [state, setState] = useState("");
  const [country, setCountry] = useState("India");
  const [paymentMethod, setPaymentMethod] = useState<"online" | "cod">("online");
  const [couponCode, setCouponCode] = useState("");
  const [appliedDiscount, setAppliedDiscount] = useState(0);
  const [couponMsg, setCouponMsg] = useState("");
  const [checkingCoupon, setCheckingCoupon] = useState(false);

  const [pinLookupMsg, setPinLookupMsg] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  // Live price breakdown from the database — the same function that decides the Razorpay amount
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);

  // Save the contact details as they are typed, so the store can follow up on
  // WhatsApp if the checkout isn't completed (admin → Analytics → Carts left behind).
  useEffect(() => {
    trackCheckoutContact({ name, mobile, email });
  }, [name, mobile, email]);

  const subtotal = cart.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const advanceAmount = COD_ADVANCE_AMOUNT;
  const appliedCoupon = appliedDiscount > 0 ? couponCode : null;

  // Fallback (only used for a moment while the quote loads)
  const fallbackTotal = Math.max(subtotal - appliedDiscount, 0);

  const shownSubtotal = quote ? quote.subtotal : subtotal;
  const shownDiscount = quote ? quote.discount : appliedDiscount;
  const orderTotal = quote ? quote.total : fallbackTotal;

  const cartKey = cart.map((item) => `${item.id}:${item.quantity}`).join("|");

  useEffect(() => {
    if (cart.length === 0) return;

    let cancelled = false;

    async function loadQuote() {
      setQuoteLoading(true);

      const items = cart.map((item) => ({
        id: item.id,
        name: item.name,
        price: item.price,
        quantity: item.quantity,
      }));

      const { data, error } = await supabase.rpc("calculate_order_total", {
        p_items: items,
        p_coupon_code: appliedCoupon,
      });

      if (cancelled) return;

      const result = Array.isArray(data) ? data[0] : data;

      if (error || !result) {
        setQuote(null);
      } else if (result.out_error) {
        setQuote(null);
        setErrorMsg(result.out_error);
      } else {
        setQuote({
          subtotal: Number(result.out_subtotal),
          discount: Number(result.out_discount_amount),
          delivery: Number(result.out_delivery_charge),
          total: Number(result.out_total_amount),
        });
      }

      setQuoteLoading(false);
    }

    loadQuote();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cartKey, appliedCoupon]);

  async function handlePinCodeChange(value: string) {
    const digitsOnly = value.replace(/\D/g, "").slice(0, 6);
    setPinCode(digitsOnly);
    setPinLookupMsg("");

    if (digitsOnly.length === 6) {
      setPinLookupMsg("Looking up city/state...");
      try {
        const res = await fetch(`https://api.postalpincode.in/pincode/${digitsOnly}`);
        const data = await res.json();

        if (data?.[0]?.Status === "Success" && data[0].PostOffice?.length > 0) {
          const office = data[0].PostOffice[0];
          setCity(office.District || "");
          setState(office.State || "");
          setPinLookupMsg("City and State auto-filled — please verify.");
        } else {
          setPinLookupMsg("Couldn't find this PIN code. Please enter city/state manually.");
        }
      } catch {
        setPinLookupMsg("Couldn't look up PIN code. Please enter city/state manually.");
      }
    }
  }

  function handleMobileChange(value: string) {
    setMobile(value.replace(/\D/g, "").slice(0, 10));
  }

  async function handleApplyCoupon() {
    if (!couponCode.trim()) {
      setCouponMsg("Please enter a coupon code.");
      return;
    }

    setCheckingCoupon(true);
    setCouponMsg("");

    const { data, error } = await supabase.rpc("validate_coupon", {
      p_coupon_code: couponCode,
      p_subtotal: subtotal,
    });

    setCheckingCoupon(false);

    if (error) {
      setCouponMsg("Failed to check coupon: " + error.message);
      setAppliedDiscount(0);
      return;
    }

    const result = Array.isArray(data) ? data[0] : data;

    if (result?.out_valid) {
      setAppliedDiscount(Number(result.out_discount_amount));
      setCouponMsg("✓ " + result.out_message);
    } else {
      setAppliedDiscount(0);
      setCouponMsg("✗ " + (result?.out_message || "This coupon is not applicable."));
    }
  }

  function removeCoupon() {
    setCouponCode("");
    setAppliedDiscount(0);
    setCouponMsg("");
  }

  async function startRazorpayPayment(isAdvanceForCod: boolean) {
    const items = cart.map((item) => ({
      id: item.id,
      name: item.name,
      price: item.price,
      quantity: item.quantity,
    }));

    const res = await fetch("/api/create-razorpay-order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items,
        couponCode: appliedCoupon,
        isAdvanceForCod,
        customer: {
          name,
          mobile,
          email,
          address,
          city,
          state,
          pinCode,
          country,
        },
      }),
    });

    const data = await res.json();

    if (!data.order) {
      setErrorMsg("Failed to start payment: " + (data.error || "Please try again."));
      setSubmitting(false);
      return;
    }

    // Safety check: the amount shown on this page must match what the server will charge
    if (!isAdvanceForCod && quote) {
      const serverTotal = Number(data.totalAmount);
      if (Math.abs(serverTotal - quote.total) > 1) {
        setErrorMsg(
          `Your order total has changed to ₹${serverTotal.toLocaleString("en-IN")} (was ₹${quote.total.toLocaleString("en-IN")}). Please review your cart and try again.`
        );
        setSubmitting(false);
        return;
      }
    }

    const options = {
      key: process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID,
      amount: data.order.amount,
      currency: "INR",
      name: "ASTRODISHA",
      description: isAdvanceForCod ? "Booking Advance (COD Order)" : "Order Payment",
      order_id: data.order.id,
      handler: async function (response: any) {
        try {
          // The server verifies the payment AND creates the order (only once)
          const verifyRes = await fetch("/api/verify-razorpay-payment", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              razorpay_order_id: response.razorpay_order_id,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature: response.razorpay_signature,
            }),
          });

          const verifyData = await verifyRes.json();

          if (!verifyData.verified) {
            setErrorMsg("Payment verification failed. Please contact support if amount was deducted.");
            setSubmitting(false);
            return;
          }

          if (verifyData.status === "completed" && verifyData.orderNumber) {
            clearCart();
            // The secret ref lets the confirmation page show this customer's order details
            router.push(
              `/order-confirmation/${verifyData.orderNumber}?ref=${encodeURIComponent(response.razorpay_order_id)}`
            );
            return;
          }

          throw new Error(verifyData.error || "Order could not be created.");
        } catch (err) {
          console.error("Order creation failed after payment:", err);
          const detail = err instanceof Error ? err.message : "Unknown error";
          setErrorMsg(
            `Something went wrong after payment (${detail}). Please contact support with your payment ID: ` +
              response.razorpay_payment_id
          );
          setSubmitting(false);
        }
      },
      modal: {
        ondismiss: function () {
          setSubmitting(false);
          setErrorMsg("Payment was cancelled.");
        },
      },
      prefill: {
        name: name,
        contact: mobile,
        email: email || undefined,
      },
      theme: {
        color: "#2D1155",
      },
    };

    const rzp = new window.Razorpay(options);

    rzp.on("payment.failed", function (response: any) {
      setSubmitting(false);
      setErrorMsg(
        "Payment failed: " + (response.error?.description || "Please try again.")
      );
    });

    rzp.open();
  }

  async function handlePlaceOrder(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg("");

    if (cart.length === 0) {
      setErrorMsg("Your cart is empty.");
      return;
    }

    if (!name || !mobile || !address || !city || !state || !pinCode) {
      setErrorMsg("Please fill in all required fields.");
      return;
    }

    if (mobile.length !== 10) {
      setErrorMsg("Please enter a valid 10-digit mobile number.");
      return;
    }

    if (pinCode.length !== 6) {
      setErrorMsg("Please enter a valid 6-digit PIN code.");
      return;
    }

    setSubmitting(true);

    try {
      if (paymentMethod === "cod") {
        await startRazorpayPayment(true);
      } else {
        await startRazorpayPayment(false);
      }
    } catch (err) {
      setErrorMsg("Failed to start payment: " + (err instanceof Error ? err.message : "Unknown error"));
      setSubmitting(false);
    }
  }

  if (cart.length === 0) {
    return (
      <div style={{ backgroundColor: "var(--astro-bg)", minHeight: "100vh", padding: "2rem", textAlign: "center" }}>
        <h1 className="astro-serif" style={{ color: "var(--astro-text)" }}>Your cart is empty</h1>
        <p style={{ color: "var(--astro-mauve)" }}>Add some products before checking out.</p>
      </div>
    );
  }

  const rowStyle: React.CSSProperties = {
    display: "flex",
    justifyContent: "space-between",
    color: "var(--astro-text)",
    marginTop: "0.4rem",
    fontSize: "0.95rem",
  };

  return (
    <>
      <Script src="https://checkout.razorpay.com/v1/checkout.js" strategy="lazyOnload" />

      <div style={{ backgroundColor: "var(--astro-bg)", minHeight: "100vh" }}>
        <div style={{ maxWidth: "700px", margin: "0 auto", padding: "2rem 1.25rem" }}>
          <h1 className="astro-serif" style={{ color: "var(--astro-text)", fontSize: "2.1rem", marginBottom: "1.5rem" }}>
            Checkout
          </h1>

          <div
            style={{
              backgroundColor: "var(--astro-card)",
              border: "1px solid var(--astro-border)",
              borderRadius: "16px",
              padding: "1.5rem",
              marginBottom: "1.5rem",
            }}
          >
            <h2 className="astro-serif" style={{ fontSize: "1.2rem", color: "var(--astro-text)", marginBottom: "1rem" }}>Order Summary</h2>
            {cart.map((item) => (
              <div
                key={item.id}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  fontSize: "0.9rem",
                  color: "var(--astro-text)",
                  marginBottom: "0.4rem",
                }}
              >
                <span>
                  {item.name} × {item.quantity}
                </span>
                <span>₹{(item.price * item.quantity).toLocaleString("en-IN")}</span>
              </div>
            ))}

            <div
              style={{
                ...rowStyle,
                borderTop: "1px solid var(--astro-border)",
                marginTop: "0.75rem",
                paddingTop: "0.75rem",
              }}
            >
              <span>Subtotal</span>
              <span>₹{shownSubtotal.toLocaleString("en-IN")}</span>
            </div>

            {shownDiscount > 0 && (
              <div style={{ ...rowStyle, color: "var(--astro-accent)", fontWeight: "bold" }}>
                <span>Discount ({couponCode})</span>
                <span>−₹{shownDiscount.toLocaleString("en-IN")}</span>
              </div>
            )}

            <div style={rowStyle}>
              <span>Delivery</span>
              <span>
                {quoteLoading && !quote
                  ? "…"
                  : quote
                  ? quote.delivery > 0
                    ? `₹${quote.delivery.toLocaleString("en-IN")}`
                    : <span style={{ color: "var(--astro-accent)", fontWeight: "bold" }}>FREE</span>
                  : "Calculated at payment"}
              </span>
            </div>

            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                fontWeight: "bold",
                color: "var(--astro-primary)",
                marginTop: "0.6rem",
                fontSize: "1.1rem",
              }}
            >
              <span>Total</span>
              <span>₹{orderTotal.toLocaleString("en-IN")}</span>
            </div>

            {paymentMethod === "cod" && (
              <p style={{ color: "var(--astro-mauve)", fontSize: "0.8rem", marginTop: "0.4rem" }}>
                Pay ₹{advanceAmount} now online · ₹{Math.max(orderTotal - advanceAmount, 0).toLocaleString("en-IN")} on delivery
              </p>
            )}

            <div style={{ marginTop: "1.1rem" }}>
              <label style={{ fontSize: "0.85rem", color: "var(--astro-text)", fontWeight: "bold" }}>
                Have a coupon code?
              </label>
              <div style={{ display: "flex", gap: "0.5rem", marginTop: "0.5rem" }}>
                <input
                  type="text"
                  placeholder="Enter coupon code"
                  value={couponCode}
                  onChange={(e) => setCouponCode(e.target.value.toUpperCase())}
                  disabled={appliedDiscount > 0}
                  style={{ ...inputStyle, marginBottom: 0, flex: 1 }}
                />
                {appliedDiscount > 0 ? (
                  <button
                    type="button"
                    onClick={removeCoupon}
                    style={{
                      backgroundColor: "#B00020",
                      color: "#fff",
                      border: "none",
                      borderRadius: "999px",
                      padding: "0 1.1rem",
                      fontSize: "0.85rem",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Remove
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleApplyCoupon}
                    disabled={checkingCoupon}
                    style={{
                      backgroundColor: "var(--astro-primary)",
                      color: "var(--astro-primary-text)",
                      border: "none",
                      borderRadius: "999px",
                      padding: "0 1.1rem",
                      fontSize: "0.85rem",
                      fontWeight: 600,
                      cursor: checkingCoupon ? "not-allowed" : "pointer",
                    }}
                  >
                    {checkingCoupon ? "Checking..." : "Apply"}
                  </button>
                )}
              </div>
              {couponMsg && (
                <p
                  style={{
                    fontSize: "0.8rem",
                    marginTop: "0.5rem",
                    fontWeight: "bold",
                    color: appliedDiscount > 0 ? "var(--astro-accent)" : "#B00020",
                  }}
                >
                  {couponMsg}
                </p>
              )}
            </div>
          </div>

          <form onSubmit={handlePlaceOrder}>
            <div
              style={{
                backgroundColor: "var(--astro-card)",
                border: "1px solid var(--astro-border)",
                borderRadius: "16px",
                padding: "1.5rem",
                marginBottom: "1.5rem",
              }}
            >
              <h2 className="astro-serif" style={{ fontSize: "1.2rem", color: "var(--astro-text)", marginBottom: "1rem" }}>
                Delivery Details
              </h2>

              <input
                type="text"
                placeholder="Full Name *"
                value={name}
                onChange={(e) => setName(e.target.value)}
                style={inputStyle}
              />
              <input
                type="tel"
                inputMode="numeric"
                placeholder="Mobile Number * (10 digits)"
                value={mobile}
                onChange={(e) => handleMobileChange(e.target.value)}
                style={inputStyle}
              />
              <input
                type="email"
                placeholder="Email (optional)"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                style={inputStyle}
              />
              <p style={{ fontSize: "12px", color: "var(--astro-mauve)", margin: "-0.25rem 0 0.9rem" }}>
                We use these details for your order, and may message you on WhatsApp if your checkout doesn&apos;t
                complete.
              </p>
              <textarea
                placeholder="House / Flat No., Street / Area *"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                style={{ ...inputStyle, minHeight: "60px" }}
              />

              <input
                type="text"
                inputMode="numeric"
                placeholder="PIN Code * (auto-fills city/state)"
                value={pinCode}
                onChange={(e) => handlePinCodeChange(e.target.value)}
                style={inputStyle}
              />
              {pinLookupMsg && (
                <p style={{ fontSize: "0.75rem", color: "var(--astro-accent)", marginTop: "-0.5rem", marginBottom: "0.75rem" }}>
                  {pinLookupMsg}
                </p>
              )}

              <input
                type="text"
                placeholder="City *"
                value={city}
                onChange={(e) => setCity(e.target.value)}
                style={inputStyle}
              />
              <input
                type="text"
                placeholder="State *"
                value={state}
                onChange={(e) => setState(e.target.value)}
                style={inputStyle}
              />
              <input
                type="text"
                placeholder="Country"
                value={country}
                onChange={(e) => setCountry(e.target.value)}
                style={inputStyle}
              />
            </div>

            <div
              style={{
                backgroundColor: "var(--astro-card)",
                border: "1px solid var(--astro-border)",
                borderRadius: "16px",
                padding: "1.5rem",
                marginBottom: "1.5rem",
              }}
            >
              <h2 className="astro-serif" style={{ fontSize: "1.2rem", color: "var(--astro-text)", marginBottom: "1rem" }}>
                Payment Method
              </h2>

              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "0.6rem",
                  marginBottom: "0.75rem",
                  padding: "0.75rem",
                  border: paymentMethod === "online" ? "1px solid var(--astro-primary)" : "1px solid var(--astro-border)",
                  borderRadius: "10px",
                  cursor: "pointer",
                }}
              >
                <input
                  type="radio"
                  name="paymentMethod"
                  checked={paymentMethod === "online"}
                  onChange={() => setPaymentMethod("online")}
                />
                <span style={{ color: "var(--astro-text)" }}>Pay Full Amount Online</span>
              </label>

              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "0.6rem",
                  padding: "0.75rem",
                  border: paymentMethod === "cod" ? "1px solid var(--astro-primary)" : "1px solid var(--astro-border)",
                  borderRadius: "10px",
                  cursor: "pointer",
                }}
              >
                <input
                  type="radio"
                  name="paymentMethod"
                  checked={paymentMethod === "cod"}
                  onChange={() => setPaymentMethod("cod")}
                />
                <span style={{ color: "var(--astro-text)" }}>
                  Cash on Delivery — Pay ₹{advanceAmount} now, rest on delivery
                </span>
              </label>
            </div>

            {errorMsg && (
              <p style={{ color: "#B00020", marginBottom: "1rem", fontWeight: "bold", fontSize: "0.9rem" }}>{errorMsg}</p>
            )}

            <button
              type="submit"
              disabled={submitting}
              style={{
                width: "100%",
                height: "52px",
                backgroundColor: "var(--astro-primary)",
                color: "var(--astro-primary-text)",
                border: "none",
                borderRadius: "999px",
                fontWeight: 600,
                fontSize: "1rem",
                cursor: submitting ? "not-allowed" : "pointer",
              }}
            >
              {submitting
                ? "Processing..."
                : paymentMethod === "cod"
                ? `Pay ₹${advanceAmount} & Place Order`
                : `Pay ₹${orderTotal.toLocaleString("en-IN")} & Place Order`}
            </button>
          </form>
        </div>
      </div>
    </>
  );
}

const inputStyle: React.CSSProperties = {
  display: "block",
  width: "100%",
  padding: "0.7rem 0.9rem",
  marginBottom: "0.75rem",
  border: "1px solid var(--astro-border)",
  borderRadius: "10px",
  backgroundColor: "#fff",
  color: "#241046",
  fontSize: "0.95rem",
};
