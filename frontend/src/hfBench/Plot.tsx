import type { PointerEvent, ReactNode } from "react";

interface Props {
  label:string;
  value:string;
  points:{x:number;y:number}[];
  current:number;
  select:(index:number)=>void;
  children:ReactNode;
}

export function Plot({label,value,points,current,select,children}:Props) {
  function pick(e:PointerEvent<HTMLDivElement>) {
    const rect=e.currentTarget.getBoundingClientRect();
    const at=100*(e.clientX-rect.left)/rect.width;
    const nearest=points.reduce((a,b,i)=>Math.abs(points[a].x-at)<Math.abs(b.x-at)?a:i,0);
    select(nearest);
  }
  return <div className="hb-chart" role="slider" aria-label={label}
    aria-valuemin={1} aria-valuemax={points.length} aria-valuenow={current+1} aria-valuetext={value} tabIndex={0}
    onPointerDown={e=>{
      if (e.button!==0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      pick(e);
    }}
    onPointerMove={e=>{if (e.currentTarget.hasPointerCapture(e.pointerId)) pick(e);}}
    onKeyDown={e=>{
      if (e.key==="ArrowRight" || e.key==="ArrowUp") select(Math.min(current+1,points.length-1));
      else if (e.key==="ArrowLeft" || e.key==="ArrowDown") select(Math.max(current-1,0));
      else if (e.key==="Home") select(0);
      else if (e.key==="End") select(points.length-1);
      else return;
      e.preventDefault();
    }}>
    {children}
    {points.map((p,i)=><i key={i} data-selected={current===i} style={{left:p.x+"%",top:p.y+"%"}}/>)}
  </div>;
}
