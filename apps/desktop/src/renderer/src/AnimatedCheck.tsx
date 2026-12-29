import type { ComponentProps } from 'react'

// mrhyddenn / slippery-bear-64. Keep the native input for focus, labels and keyboard control.
export function AnimatedCheck({ type = 'checkbox', ...props }: ComponentProps<'input'>) {
  return (
    <span className="animated-check">
      <input type={type} {...props} />
      <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
        {type === 'radio' ? (
          <>
            <circle cx="9" cy="9" r="8" />
            <circle className="radio-dot" cx="9" cy="9" r="4" />
          </>
        ) : (
          <>
            <path d="M1,9 L1,3.5 C1,2 2,1 3.5,1 L14.5,1 C16,1 17,2 17,3.5 L17,14.5 C17,16 16,17 14.5,17 L3.5,17 C2,17 1,16 1,14.5 L1,9 Z" />
            <polyline points="1 9 7 14 15 4" />
          </>
        )}
      </svg>
    </span>
  )
}
