import {
  OpcOrbitLoader as CoreLoader,
  OpcOrbitMark as CoreMark,
  type OpcOrbitBrandClasses,
  type OpcOrbitLoaderProps,
  type OpcOrbitMarkProps,
} from './OpcOrbitBrandCore';
import styles from './OpcOrbitBrand.module.css';

export type { OpcOrbitMarkProps, OpcOrbitLoaderProps };

const classes: OpcOrbitBrandClasses = {
  root: styles.root,
  ring: styles.ring,
  cometHead: styles.cometHead,
  cometTail: styles.cometTail,
};

export function OpcOrbitMark(props: OpcOrbitMarkProps) {
  return <CoreMark {...props} classes={classes} />;
}

export function OpcOrbitLoader(props: OpcOrbitLoaderProps) {
  return <CoreLoader {...props} classes={classes} />;
}
