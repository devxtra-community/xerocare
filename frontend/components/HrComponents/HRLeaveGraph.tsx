'use client';

import { useEffect, useState } from 'react';
import api from '@/lib/api';
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from 'recharts';
import { ChartTooltipContent } from '@/components/ui/ChartTooltip';

interface LeaveData {
  day: string;
  leaves: number;
}

export default function HRLeaveGraph() {
  const [data, setData] = useState<LeaveData[]>([]);

  useEffect(() => {
    api
      .get('/e/payroll/attendance-summary')
      .then((response) => {
        setData(
          response.data.data.employees.map(
            (employee: {
              first_name?: string;
              last_name?: string;
              email: string;
              leaveCount: number;
            }) => ({
              day:
                `${employee.first_name || ''} ${employee.last_name || ''}`.trim() || employee.email,
              leaves: employee.leaveCount,
            }),
          ),
        );
      })
      .catch(() => setData([]));
  }, []);

  return (
    <div className="bg-card p-5 rounded-2xl shadow-sm border border-primary/30 flex flex-col h-[300px] w-full">
      <div className="flex-1 w-full min-h-0 pt-4">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={data} margin={{ top: 5, right: 20, left: -20, bottom: 5 }}>
            <CartesianGrid
              strokeDasharray="3 3"
              vertical={false}
              stroke="var(--chart-grid)"
              strokeOpacity={0.5}
            />
            <XAxis
              dataKey="day"
              tick={{ fill: 'var(--chart-slate)', fontSize: 9, fontWeight: 700 }}
              axisLine={false}
              tickLine={false}
              dy={10}
            />
            <YAxis
              tick={{ fill: 'var(--chart-slate)', fontSize: 9, fontWeight: 700 }}
              axisLine={false}
              tickLine={false}
            />
            <Tooltip
              content={
                <ChartTooltipContent
                  labelFormatter={(label) => String(label)}
                  valueFormatter={(val) => `${val} leave days`}
                />
              }
            />
            <Line
              type="monotone"
              dataKey="leaves"
              stroke="var(--primary)"
              strokeWidth={3}
              dot={{ r: 4, fill: 'var(--primary)', strokeWidth: 2, stroke: 'var(--card)' }}
              activeDot={{ r: 6, fill: 'var(--primary)', strokeWidth: 0 }}
            />
          </LineChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
