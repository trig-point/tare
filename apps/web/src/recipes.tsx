import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import type { FormEvent } from "react";
import { ApiError } from "./api.ts";
import { RecipeMethod } from "./recipe-method.tsx";
import {
  type RecipeSearch,
  type Recipes,
  readSearch,
  recipesQuery,
} from "./recipes-api.ts";
import { Button, Input } from "./shared/ui/index.ts";
import { Badge } from "./slots.tsx";
import { displayNumber } from "./today-api.ts";
import "./health.css";

export function RecipesPage({
  person,
  online,
}: {
  person: number;
  online: boolean;
}) {
  const raw = useRouterState({ select: (state) => state.location.search });
  const read = readSearch(raw);
  const search = read ?? {};
  const navigate = useNavigate();
  const result = useQuery({
    ...recipesQuery(person, search),
    enabled: online && read !== null,
  });
  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const entries = [...new FormData(event.currentTarget)].filter(
      ([name, value]) => value !== "" && !(name === "sort" && value === "name"),
    );
    void navigate({
      to: "/recipes",
      // As numbers, or the router quotes them in the URL.
      search: Object.fromEntries(
        entries.map(([name, value]) => [
          name,
          /_(min|max)$/.test(name) ? Number(value) : value,
        ]),
      ),
      replace: true,
    });
  }
  return (
    <section aria-label="Recipes" className="p-0 pb-6">
      <h1>Recipes</h1>
      <Filters key={JSON.stringify(raw)} search={search} apply={apply} />
      {read ? (
        <RecipeResults
          search={search}
          data={result.data}
          error={result.error}
          online={online}
        />
      ) : (
        <p role="alert" className="mt-5">
          Check the filter values
        </p>
      )}
    </section>
  );
}

function Filters({
  search,
  apply,
}: {
  search: RecipeSearch;
  apply: (event: FormEvent<HTMLFormElement>) => void;
}) {
  const field = (
    name: Exclude<keyof RecipeSearch, "sort">,
    label: string,
    numeric = false,
  ) => (
    <div className="body-field">
      <label htmlFor={`recipes-${name}`}>{label}</label>
      <Input
        id={`recipes-${name}`}
        name={name}
        defaultValue={[search[name] ?? []].flat().join(", ")}
        {...(numeric
          ? { type: "number", min: 0, step: "any", inputMode: "decimal" }
          : { maxLength: name === "exclude" ? 1200 : 60 })}
      />
    </div>
  );
  return (
    <form className="body-form" onSubmit={apply} aria-label="Filters">
      <div className="body-pair">
        {field("text", "Name or ingredient")}
        {field("slot", "Meal slot")}
      </div>
      <div className="grid grid-cols-3 items-end gap-3">
        {field("kcal_min", "Min kcal", true)}
        {field("kcal_max", "Max kcal", true)}
        {field("protein_min", "Min protein (g)", true)}
      </div>
      <div>
        {field("exclude", "Exclude (comma separated)")}
        <p className="body-note mt-1">
          Matches ingredient names only. Not an allergy check.
        </p>
      </div>
      <div className="body-field">
        <label htmlFor="recipes-sort">Sort</label>
        <select
          id="recipes-sort"
          name="sort"
          defaultValue={search.sort ?? "name"}
        >
          <option value="name">Name</option>
          <option value="protein_per_kcal">Most protein per kcal</option>
        </select>
      </div>
      <div className="flex items-center gap-4">
        <Button type="submit">Show recipes</Button>
        <Link
          to="/recipes"
          search={{}}
          replace
          // An unchanged URL does not remount the form, so typed values need their own reset.
          onClick={(event) => event.currentTarget.closest("form")?.reset()}
          className="inline-flex min-h-11 items-center text-accent underline underline-offset-2"
        >
          Clear
        </Link>
      </div>
    </form>
  );
}

export function RecipeResults({
  search,
  data,
  error,
  online,
}: {
  search: RecipeSearch;
  data: Recipes | undefined;
  error: Error | null;
  online: boolean;
}) {
  const failure = error && (
    <p role="alert" className="mt-5">
      {error instanceof ApiError && error.status === 400
        ? "Check the filter values"
        : "Couldn’t load recipes"}
    </p>
  );
  if (failure && !data) return failure;
  if (!data)
    return (
      <p className="body-note mt-5">
        {online ? "Loading..." : "Unavailable offline"}
      </p>
    );
  const unknownNutrition = data.left_out?.unknown_nutrition ?? 0;
  const unknownIngredient = data.left_out?.unknown_ingredient ?? 0;
  const filtered = Object.entries(search).some(
    ([name, value]) => name !== "sort" && String(value ?? "").trim(),
  );
  return (
    <div className="mt-5">
      {failure}
      {unknownNutrition > 0 && (
        <p className="body-note">{`Left out, nutrition unknown: ${unknownNutrition}`}</p>
      )}
      {unknownIngredient > 0 && (
        <p className="body-note">{`Left out, ingredient name unknown: ${unknownIngredient}`}</p>
      )}
      {data.recipes.length === 0 ? (
        <p className="body-note">
          {filtered ? "No recipes match these filters" : "No recipes yet"}
        </p>
      ) : (
        <ul className="body-list mt-2" aria-label="Results">
          {data.recipes.map((recipe) => (
            <Recipe key={recipe.id} recipe={recipe} />
          ))}
        </ul>
      )}
    </div>
  );
}

function Recipe({ recipe }: { recipe: Recipes["recipes"][number] }) {
  const figure = (value: number | null | undefined) =>
    value == null ? "unknown" : displayNumber(value);
  const nutrition = recipe.nutrition?.per_container;
  return (
    <li className="border-b border-border [overflow-wrap:anywhere]">
      <details className="m-0">
        <summary className="cursor-pointer py-3">
          <span className="font-semibold">{recipe.name}</span>{" "}
          <Badge tone={recipe.state === "approved" ? "ok" : "plain"}>
            {recipe.state === "approved" ? "Approved" : "Draft"}
          </Badge>
          <span className="body-note numeric block">
            {nutrition
              ? `${figure(nutrition.kcal)} kcal, ${figure(nutrition.protein_g)} g protein per container`
              : "Nutrition unknown"}
          </span>
        </summary>
        <p className="body-note">{recipe.slot}</p>
        <p className="m-0 mt-2">Ingredients</p>
        <ul className="m-0 list-disc pl-5">
          {recipe.inputs.map((input, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: one food can appear twice
            <li key={index}>
              {`${input.amount} ${input.food_name ?? "unnamed food"}`}
              {input.note && (
                <span className="text-ink-2">{`, ${input.note}`}</span>
              )}
            </li>
          ))}
        </ul>
        {!recipe.steps && <p className="body-note mt-2">No steps yet</p>}
        <RecipeMethod {...recipe} />
      </details>
    </li>
  );
}
