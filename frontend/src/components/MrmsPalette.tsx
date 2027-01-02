import { palettes, type Palette } from "../mrms";

export function MrmsPalette({ value, change }: { value: Palette; change: (value: Palette) => void }) {
  const bands = palettes[value];
  return <div className="mrms-palette">
    <label>MRMS · dBZ
      <select aria-label="MRMS palette" value={value} onChange={e => change(e.target.value as Palette)}>
        {Object.keys(palettes).map(name => <option key={name}>{name}</option>)}
      </select>
    </label>
    <div className="mrms-scale" aria-label="Reflectivity thresholds in dBZ">
      {bands.map(([dbz, color], i) =>
        <span key={dbz} style={{ borderColor: color }} title={dbz + " dBZ and above"}>
          {dbz}{i === bands.length - 1 ? "+" : ""}
        </span>)}
    </div>
  </div>;
}
