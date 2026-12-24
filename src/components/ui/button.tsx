import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";
import { cn } from "@/lib/utils";

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-[7px] whitespace-nowrap rounded-[8px] text-[13px] font-medium transition-[background-color,border-color,color,box-shadow] duration-100 disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default: "border border-transparent bg-primary text-primary-foreground shadow-xs hover:bg-primary-hover",
        outline: "border border-input bg-card text-foreground hover:border-border-strong hover:bg-soft",
        ghost: "text-secondary hover:bg-muted hover:text-foreground",
        destructive: "bg-destructive text-card hover:bg-destructive-hover",
      },
      size: {
        default: "min-h-[34px] px-3.5 py-[5px]",
        sm: "min-h-[28px] gap-1.5 px-2.5 text-[12px] [&_svg]:size-3.5",
        icon: "h-[34px] w-[34px] p-0",
      },
    },
    defaultVariants: { variant: "default", size: "default" },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild, ...props }, ref) => {
    const Comp = asChild ? Slot : "button";
    return <Comp className={cn(buttonVariants({ variant, size, className }))} ref={ref} {...props} />;
  },
);
Button.displayName = "Button";
