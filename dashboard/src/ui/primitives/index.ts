/**
 * Page-neutral Base UI / shadcn (`base-nova`) primitives for all dashboard routes.
 * All popups run inside `ReportsCspProvider` (`disableStyleElements`) for strict `style-src 'self'`.
 */

export { ReportsCspProvider, type ReportsCspProviderProps } from './csp-provider.tsx';
export { Button, buttonVariants } from './button.tsx';
export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectScrollDownButton,
  SelectScrollUpButton,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from './select.tsx';
export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
} from './dialog.tsx';
export {
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
} from './alert-dialog.tsx';
export {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from './popover.tsx';
export {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from './dropdown-menu.tsx';
export { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './tooltip.tsx';
export { Collapsible, CollapsibleContent, CollapsibleTrigger } from './collapsible.tsx';
export { Input } from './input.tsx';
export { Switch } from './switch.tsx';
export * from './surfaces.tsx';
export * from './tabs.tsx';
export { FileDropzone } from './file-dropzone.tsx';
export { PageHeader } from './page-header.tsx';
