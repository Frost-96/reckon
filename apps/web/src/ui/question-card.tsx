import { Button } from "./button.tsx";

interface QuestionCardProps {
  options: readonly string[];
  answerable: boolean;
  onChoose(option: string): void;
}

export function QuestionCard({ options, answerable, onChoose }: QuestionCardProps) {
  return (
    <div className="mt-2 flex flex-wrap gap-1.5 rounded-lg border border-line bg-bg p-2">
      {options.map((option) => (
        <Button key={option} disabled={!answerable} onClick={() => onChoose(option)}>
          {option}
        </Button>
      ))}
    </div>
  );
}
