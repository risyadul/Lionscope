import { Select, SelectContent, SelectItem, SelectTrigger } from '../../ui/primitives/index.ts';

interface Props {
  methods: readonly string[];
  value: string | null;
  onChange: (method: string | null) => void;
  id?: string;
  'aria-invalid'?: boolean;
  'aria-describedby'?: string;
}
export function MethodSelect({ methods, value, onChange, ...props }: Props) {
  const any = props.id ? 'Any' : 'All methods';
  return (
    <Select value={value ?? '*'} onValueChange={(method) => onChange(method === '*' ? null : method)}>
      <SelectTrigger {...props} aria-label="Method" className="net-select">
        {value ?? any}
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="*">{any}</SelectItem>
        {methods.map((method) => (
          <SelectItem key={method} value={method}>
            {method}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
