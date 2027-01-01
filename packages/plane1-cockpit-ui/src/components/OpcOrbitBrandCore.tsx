import { useId } from 'react';

export interface OpcOrbitBrandClasses {
  readonly root: string;
  readonly ring: string;
  readonly cometHead: string;
  readonly cometTail: string;
}

const defaultClasses: OpcOrbitBrandClasses = {
  root: 'e4-root',
  ring: 'e4-ring',
  cometHead: 'e4-cometHead',
  cometTail: 'e4-cometTail',
};

type CoreOptions = { readonly classes?: OpcOrbitBrandClasses };

const MASK_GAP_PATH =
  'M56.5 17.4L56.1 18.8L55.2 20.5L53.9 22.3L52.2 24.3L50.2 26.4L47.8 28.5L45.2 30.7L42.3 32.9L39.3 35.1L36.1 37.1L32.9 39.1L29.6 40.9L26.4 42.5L23.3 43.9L20.3 45L17.6 46L15.1 46.6L12.8 47L11 47L9.5 46.8';

const RING_O_PATH =
  'M12.2 32A19.8 19.8 0 1 0 51.8 32A19.8 19.8 0 1 0 12.2 32ZM18.8 32A13.2 13.2 0 1 0 45.2 32A13.2 13.2 0 1 0 18.8 32Z';

const MARK_BACK_ORBIT_PATH =
  'M42.6 15.3L45.3 14.3L47.8 13.5L50.1 13L52.2 12.7L54 12.7L55.7 13L57.1 13.9L58.1 15.3L55 16.3L54.9 16L54.5 15.6L53.7 15.3L52.3 15.2L50.5 15.2L48.3 15.6L45.9 16.2L43.2 17.1Z M6.9 47.3L6.1 45.8L5.9 44.1L6.3 42.5L7.1 40.8L8.3 39.1L9.8 37.3L11.6 35.3L13.7 33.3L15 34.7L13.1 36.7L11.4 38.6L10.2 40.4L9.3 42L8.9 43.3L8.8 44.2L8.9 44.8L9.2 44.9Z';

const MARK_FRONT_ORBIT_PATH =
  'M57.3 14.1L58.3 16.1L58.3 18.3L57.5 20.7L56 23.1L54 25.7L51.5 28.4L48.5 31.2L45.1 34L41.4 36.7L37.5 39.2L33.4 41.6L29.4 43.8L25.4 45.6L21.6 47.1L18.1 48.2L14.8 48.8L12 49.1L9.5 48.8L7.5 47.8L6.2 46.1L8.9 44.8L9.3 45L10.2 45.2L11.8 45.1L14.1 44.8L16.8 44L20 42.8L23.5 41.3L27.2 39.5L31.1 37.5L34.9 35.2L38.7 32.7L42.2 30.2L45.5 27.6L48.3 25.1L50.8 22.8L52.7 20.6L54 18.8L54.7 17.4L55 16.5L55 16Z';

const LOADER_BACK_TRACK_PATH =
  'M42.6 15.3L47.8 13.5L52.2 12.7L55.7 13L58.1 15.3L55 16.3L54.5 15.6L52.3 15.2L48.3 15.6L43.2 17.1Z M6.9 47.3L5.9 44.1L7.1 40.8L9.8 37.3L13.7 33.3L15 34.7L11.4 38.6L9.3 42L8.8 44.2L9.2 44.9Z';

const LOADER_FRONT_TRACK_PATH =
  'M57.3 14.1L58.4 17.6L57 21.5L54 25.7L49.5 30.3L43.9 34.9L37.5 39.2L30.7 43.1L24.1 46.1L18.1 48.2L12.9 49L8.8 48.6L6.2 46.1L8.9 44.8L9.9 45.1L12.5 45.1L16.8 44L22.3 41.9L28.5 38.9L34.9 35.2L41.1 31L46.5 26.8L50.8 22.8L53.6 19.4L54.9 17L55 16Z';

const LOADER_COMET_PATH =
  'M60.6 30.5A28.6 7.8 0 1 1 3.4 30.5A28.6 7.8 0 1 1 60.6 30.5Z';

function sanitizeSvgId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '');
  return cleaned.length > 0 ? cleaned : '0';
}

export interface OpcOrbitMarkProps {
  size?: number;
  className?: string;
  label?: string;
  decorative?: boolean;
}

export interface OpcOrbitLoaderProps {
  size?: number;
  className?: string;
  label?: string;
  decorative?: boolean;
  active?: boolean;
}

export function OpcOrbitMark({
  classes = defaultClasses,
  size = 24,
  className,
  label = 'OpcOrbit',
  decorative = false,
}: OpcOrbitMarkProps & CoreOptions) {
  const safeId = sanitizeSvgId(useId());
  const maskId = `opcorbit-mark-${safeId}-mask`;
  const svgClassName = className ? `${classes.root} ${className}` : classes.root;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 64 64"
      width={size}
      height={size}
      fill="none"
      className={svgClassName}
      aria-hidden={decorative ? true : undefined}
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : label}
    >
      <defs>
        <mask id={maskId} maskUnits="userSpaceOnUse">
          <rect width="64" height="64" fill="#fff" />
          <path
            d={MASK_GAP_PATH}
            stroke="#000"
            strokeWidth={9.8}
            strokeLinecap="round"
          />
        </mask>
      </defs>
      <path d={MARK_BACK_ORBIT_PATH} fill="currentColor" />
      <path
        d={RING_O_PATH}
        fill="currentColor"
        fillRule="evenodd"
        mask={`url(#${maskId})`}
      />
      <path d={MARK_FRONT_ORBIT_PATH} fill="currentColor" />
    </svg>
  );
}

export function OpcOrbitLoader({
  classes = defaultClasses,
  size = 24,
  className,
  label,
  decorative = false,
  active = true,
}: OpcOrbitLoaderProps & CoreOptions) {
  const safeId = sanitizeSvgId(useId());

  if (!active) {
    return (
      <OpcOrbitMark
        classes={classes}
        size={size}
        className={className}
        label={label}
        decorative={decorative}
      />
    );
  }

  const maskId = `opcorbit-loader-${safeId}-mask`;
  const backClipId = `opcorbit-loader-${safeId}-back`;
  const frontClipId = `opcorbit-loader-${safeId}-front`;
  const svgClassName = className ? `${classes.root} ${className}` : classes.root;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 64 64"
      width={size}
      height={size}
      fill="none"
      className={svgClassName}
      aria-hidden={decorative ? true : undefined}
      role={decorative ? undefined : 'status'}
      aria-label={decorative ? undefined : (label ?? 'OpcOrbit Loading')}
    >
      <defs>
        <mask id={maskId} maskUnits="userSpaceOnUse">
          <rect width="64" height="64" fill="#fff" />
          <path
            d={MASK_GAP_PATH}
            stroke="#000"
            strokeWidth={9.8}
            strokeLinecap="round"
          />
        </mask>
        <clipPath id={backClipId}>
          <rect x="-12" y="-12" width="88" height="42.5" />
        </clipPath>
        <clipPath id={frontClipId}>
          <rect x="-12" y="30.5" width="88" height="45.5" />
        </clipPath>
      </defs>
      <path d={LOADER_BACK_TRACK_PATH} fill="currentColor" opacity={0.28} />
      <g transform="rotate(-32.0 32.0 30.5)" clipPath={`url(#${backClipId})`}>
        <path
          className={classes.cometTail}
          d={LOADER_COMET_PATH}
          stroke="currentColor"
          strokeWidth={3.2}
          strokeLinecap="round"
          opacity={0.16}
        />
        <path
          className={classes.cometHead}
          d={LOADER_COMET_PATH}
          stroke="currentColor"
          strokeWidth={3.5}
          strokeLinecap="round"
          opacity={0.4}
        />
      </g>
      <path
        className={classes.ring}
        d={RING_O_PATH}
        fill="currentColor"
        fillRule="evenodd"
        mask={`url(#${maskId})`}
      />
      <path d={LOADER_FRONT_TRACK_PATH} fill="currentColor" opacity={0.3} />
      <g transform="rotate(-32.0 32.0 30.5)" clipPath={`url(#${frontClipId})`}>
        <path
          className={classes.cometTail}
          d={LOADER_COMET_PATH}
          stroke="currentColor"
          strokeWidth={4.5}
          strokeLinecap="round"
          opacity={0.36}
        />
        <path
          className={classes.cometHead}
          d={LOADER_COMET_PATH}
          stroke="currentColor"
          strokeWidth={4.6}
          strokeLinecap="round"
        />
      </g>
    </svg>
  );
}
