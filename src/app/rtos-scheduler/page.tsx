import type { Metadata } from "next";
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
    </Bounded>
  );
}
