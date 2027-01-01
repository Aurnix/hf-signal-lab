import { createContext, lazy, Suspense, useCallback, useContext, useState, type ReactNode } from "react";

const Bench = lazy(() => import("./Bench"));
const OpenBench = createContext<() => void>(()=>{});
export const useHFBench = () => useContext(OpenBench);

// Keep simulations available while switching workspaces. The dialog itself
// drops selected audio when it closes. No station or callsign is required.
export function HFBenchHost({children}:{children:ReactNode}) {
  const [visible,setVisible]=useState<boolean|null>(null);
  const open=useCallback(()=>setVisible(true),[]);
  const close=useCallback(()=>setVisible(false),[]);
  return <OpenBench.Provider value={open}>
    {children}
    {visible!==null && <Suspense fallback={null}><Bench open={visible} close={close}/></Suspense>}
  </OpenBench.Provider>;
}
