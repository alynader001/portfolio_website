import type { Metadata } from "next";
import Link from "next/link";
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
      <p className="mt-10 text-sm text-slate-400">
        Curious how it&apos;s built?{" "}
        <Link href="/projects/learning-to-balance" className="font-bold text-green-600 hover:underline">
          Read the write-up
        </Link>
      </p>
    </Bounded>
  );
}
