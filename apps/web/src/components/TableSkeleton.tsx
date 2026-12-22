import { Skeleton, Table, VisuallyHidden } from '@mantine/core';

/** The shape of a table while it loads, so the page does not jump when it arrives. */
export function TableSkeleton({ rows = 5, columns = 4 }: { rows?: number; columns?: number }) {
  return (
    <Table verticalSpacing="sm">
      <Table.Tbody>
        <Table.Tr>
          <Table.Td colSpan={columns}>
            <VisuallyHidden>Loading</VisuallyHidden>
            <Skeleton height={1} />
          </Table.Td>
        </Table.Tr>
        {Array.from({ length: rows }, (_, row) => (
          <Table.Tr key={row} aria-hidden="true">
            {Array.from({ length: columns }, (_, column) => (
              <Table.Td key={column}>
                <Skeleton
                  height={14}
                  radius="sm"
                  width={column === 0 ? '40%' : column === 1 ? '70%' : '55%'}
                />
              </Table.Td>
            ))}
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}
