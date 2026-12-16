import type { Metadata } from "next";
import Bounded from "@/components/Bounded";
import BalanceRL from "@/components/balance-rl/BalanceRL";

export const metadata: Metadata = {
  title: "Learning to Balance | Aly Ahmed",
  description:
    "A two-wheeled balancing robot that learns to stand up with PPO, trained live in your browser, compared against LQR and PID.",
};

export default function Page() {
  return (
    <Bounded className="min-h-screen pt-28 md:pt-32">
      <BalanceRL />
    </Bounded>
  );
}
