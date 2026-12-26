import type { ComponentType, SVGProps } from 'react'

export interface NodeIconProps extends SVGProps<SVGSVGElement> {
  size?: number | string
  strokeWidth?: number | string
}

export type NodeIconComponent = ComponentType<NodeIconProps>

/**
 * 6-bar rounded audio waveform icon matching the minimalist canvas node style.
 */
export function AudioNodeIcon({ size = 24, className, strokeWidth: _strokeWidth, ...props }: NodeIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
      {...props}
    >
      <rect x="2.7" y="9.8" width="1.6" height="4.4" rx="0.8" fill="currentColor" />
      <rect x="6.1" y="5.8" width="1.6" height="12.4" rx="0.8" fill="currentColor" />
      <rect x="9.5" y="2.8" width="1.6" height="18.4" rx="0.8" fill="currentColor" />
      <rect x="12.9" y="7.6" width="1.6" height="8.8" rx="0.8" fill="currentColor" />
      <rect x="16.3" y="4.9" width="1.6" height="14.2" rx="0.8" fill="currentColor" />
      <rect x="19.7" y="9.8" width="1.6" height="4.4" rx="0.8" fill="currentColor" />
    </svg>
  )
}

/**
 * Faceted geometric sun + dual-peak mountain icon for Image nodes.
 */
export function ImageNodeIcon({ size = 24, className, strokeWidth: _strokeWidth, ...props }: NodeIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
      {...props}
    >
      <circle cx="7.3" cy="6.1" r="2.25" fill="currentColor" />
      <path d="M2.0 20.6L7.6 11.4L10.3 14.0L6.6 20.6H2.0Z" fill="currentColor" />
      <path d="M8.1 20.6L15.1 3.4L16.6 14.2L8.1 20.6Z" fill="currentColor" />
      <path d="M17.3 7.6L22.0 20.6H10.8L18.2 15.6L17.3 7.6Z" fill="currentColor" />
    </svg>
  )
}

/**
 * Faceted geometric 3-piece play triangle icon for Video nodes.
 */
export function VideoNodeIcon({ size = 24, className, strokeWidth: _strokeWidth, ...props }: NodeIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
      {...props}
    >
      <path d="M4.2 4.2L9.0 9.0V15.0L4.2 19.8V4.2Z" fill="currentColor" />
      <path d="M5.2 2.4L21.2 11.0L15.4 11.4L10.2 8.2L5.2 2.4Z" fill="currentColor" />
      <path d="M5.2 21.6L10.2 15.8L15.4 12.6L21.2 13.0L5.2 21.6Z" fill="currentColor" />
    </svg>
  )
}

/**
 * Minimalist "A" + text lines icon for Text nodes.
 */
export function TextNodeIcon({ size = 24, className, strokeWidth = 2, ...props }: NodeIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
      {...props}
    >
      <path d="M3.5 13.5L7.5 4.5L11.5 13.5" />
      <path d="M4.9 10.8H10.1" />
      <path d="M14.5 5.8H20.5" />
      <path d="M14.5 12.5H20.5" />
      <path d="M3.5 19.2H20.5" />
    </svg>
  )
}
