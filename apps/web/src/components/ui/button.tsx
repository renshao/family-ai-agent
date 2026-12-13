/** Button in the shadcn/ui style: variants and sizes via class-variance-authority. */
import { cva, type VariantProps } from "class-variance-authority";
import type { ButtonHTMLAttributes } from "react";
import { cn } from "../../lib/utils.ts";

/** Class builder for buttons; also usable on links that should look like buttons. */
export const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 rounded-xl font-medium transition-colors select-none disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500",
  {
    variants: {
      variant: {
        default: "bg-indigo-600 text-white active:bg-indigo-700",
        secondary: "bg-neutral-100 text-neutral-900 active:bg-neutral-200",
        outline: "border border-neutral-300 bg-white active:bg-neutral-100",
        ghost: "text-neutral-700 active:bg-neutral-100",
        destructive: "bg-red-600 text-white active:bg-red-700",
        link: "text-indigo-600 underline-offset-4 active:underline",
      },
      size: {
        // 44px minimum tap targets (Apple HIG).
        default: "min-h-11 px-4 py-2 text-base",
        sm: "min-h-9 px-3 text-sm",
        lg: "min-h-12 px-6 text-base",
        icon: "size-11",
      },
    },
    defaultVariants: { variant: "default", size: "default" },
  },
);

/** A button. `variant` and `size` pick the look; everything else is a normal `<button>` prop. */
export function Button({
  className,
  variant,
  size,
  type = "button",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & VariantProps<typeof buttonVariants>) {
  return <button type={type} className={cn(buttonVariants({ variant, size }), className)} {...props} />;
}
