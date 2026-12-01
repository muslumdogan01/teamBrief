import type { ComponentProps } from 'react'

type AccountButtonProps = Omit<ComponentProps<'button'>, 'className'> & {
  variant?: 'primary' | 'secondary' | 'danger'
}

export default function AccountButton({ variant = 'secondary', type = 'button', ...props }: AccountButtonProps) {
  const appearance = variant === 'primary' ? 'primary' : 'secondary-button'
  return <button {...props} type={type} className={`account-button ${appearance}`} data-variant={variant} />
}
