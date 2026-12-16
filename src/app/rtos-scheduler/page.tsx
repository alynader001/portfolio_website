import type { Metadata } from "next";
import Link from "next/link";
import Bounded from "@/components/Bounded";
import RtosScheduler from "@/components/rtos-scheduler/RtosScheduler";

export const metadata: Metadata = {
  title: "RTOS Scheduler Visualizer | Aly Ahmed",
  description:
    "A fixed-priority preemptive RTOS kernel written in C and compiled to WebAssembly. Watch preemption, priority inversion and deadline misses in your browser.",
};

export default function Page() {
  return (
    <Bounded className="min-h-screen pt-28 md:pt-32">
      <RtosScheduler />
      <p className="mt-10 text-sm text-slate-400">
        Curious how it&apos;s built?{" "}
        <Link href="/projects/rtos-scheduler" className="font-bold text-green-600 hover:underline">
          Read the write-up
        </Link>
      </p>
    </Bounded>
  );
}
