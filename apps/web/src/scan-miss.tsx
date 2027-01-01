import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ApiError } from "./api.ts";
import type { BarcodeScan } from "./barcode.ts";
import { addFoodSearchQuery, attachFoodBarcode } from "./food-api.ts";
import { RowSkeleton } from "./row-skeleton.tsx";
import { Button, Input } from "./shared/ui/index.ts";

const hint = "text-sm text-ink-2";

export function ScanMiss({
  scan,
  person,
  online,
  photoAvailable,
  onAttach,
  attached,
  takePhoto,
  createFood,
}: {
  scan: BarcodeScan;
  person: number;
  online: boolean;
  photoAvailable: boolean;
  onAttach: () => void;
  attached: () => void;
  takePhoto: () => void;
  createFood: () => void;
}) {
  const [picking, setPicking] = useState(false);
  const [term, setTerm] = useState("");
  const matches = useQuery(
    addFoodSearchQuery(person, term.trim(), online && picking),
  );
  const foods =
    matches.data?.filter((food) => food.reference.kind === "food") ?? [];
  const attach = useMutation({
    mutationFn: (foodId: number) => attachFoodBarcode(foodId, scan.value),
    onSuccess: attached,
    retry: 0,
  });
  return (
    <div className="grid gap-2">
      <p className={hint}>No exact match</p>
      <p className={hint}>Barcode {scan.value}</p>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="secondary"
          disabled={!online || attach.isPending}
          aria-expanded={picking}
          onClick={() => setPicking(!picking)}
        >
          Pick saved food
        </Button>
        <Button
          type="button"
          variant="secondary"
          disabled={!online || !photoAvailable || attach.isPending}
          onClick={takePhoto}
        >
          Take label photo
        </Button>
        <Button
          type="button"
          variant="secondary"
          disabled={attach.isPending}
          onClick={createFood}
        >
          Create new food
        </Button>
      </div>
      {picking && (
        <div className="grid gap-2">
          <Input
            type="search"
            aria-label="Search saved foods"
            placeholder="Search by name"
            maxLength={200}
            value={term}
            disabled={attach.isPending}
            onChange={(event) => {
              setTerm(event.target.value);
              attach.reset();
            }}
          />
          {matches.isError && <p role="alert">Couldn’t search foods</p>}
          {term.trim() && matches.isFetching && <RowSkeleton />}
          {matches.isSuccess && foods.length === 0 && (
            <p className={hint}>No saved foods found</p>
          )}
          {foods.map((food) => (
            <Button
              key={food.reference.id}
              type="button"
              variant="secondary"
              disabled={!online || attach.isPending}
              onClick={() => {
                onAttach();
                attach.mutate(food.reference.id);
              }}
            >
              Attach to {food.name}
            </Button>
          ))}
          {attach.isError && (
            <p role="alert">
              {attach.error instanceof ApiError &&
              attach.error.code === "barcode_already_attached"
                ? "Barcode belongs to another food"
                : "Couldn’t attach barcode"}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
