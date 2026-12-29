/** The card and its echoes from the app icon (public/icon.svg), without the background. */
const ECHOES = [
  ['orange', 'M198 136H228a32 32 0 0 1 32 32v176a32 32 0 0 1-32 32H198a32 32 0 0 0 32-32v-176a32 32 0 0 0-32-32z'],
  ['yellow', 'M245 136H271a32 32 0 0 1 32 32v176a32 32 0 0 1-32 32H245a32 32 0 0 0 32-32v-176a32 32 0 0 0-32-32z'],
  ['green', 'M291 136H313a32 32 0 0 1 32 32v176a32 32 0 0 1-32 32H291a32 32 0 0 0 32-32v-176a32 32 0 0 0-32-32z'],
  ['blue', 'M336 136H354a32 32 0 0 1 32 32v176a32 32 0 0 1-32 32H336a32 32 0 0 0 32-32v-176a32 32 0 0 0-32-32z'],
  ['violet', 'M380 136H394a32 32 0 0 1 32 32v176a32 32 0 0 1-32 32H380a32 32 0 0 0 32-32v-176a32 32 0 0 0-32-32z'],
];

export function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="86 136 340 240" aria-hidden="true">
      <rect x="86" y="136" width="130" height="240" rx="32" fill="var(--rainbow-red)" />
      {ECHOES.map(([color, d]) => (
        <path key={color} d={d} fill={`var(--rainbow-${color})`} />
      ))}
    </svg>
  );
}
